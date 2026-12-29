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
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  LibraryScope,
  PhysicalFileType,
  QueueName,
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
import { factory, newEmbedding } from 'test/small.factory.js';
import { getActiveForkKyselyDB, getKyselyDB } from 'test/utils.js';

let primaryDb: Kysely<DB>;

type HarnessOptions = {
  db?: Kysely<DB>;
  resolveJobs?: boolean;
};

const createHarness = (options: HarnessOptions = {}) => {
  const { sut: service, ctx } = newMediumService(AssetService, {
    database: options.db ?? primaryDb,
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
      // FL-412: asset deletion checks shared original ownership before releasing pending moves.
      PhysicalFileRepository,
      // FL-353: asset reads consult config settings and place metadata repositories.
      ConfigRepository,
      SearchRepository,
      SystemMetadataRepository,
      // FL-1986: Photos-originated trash re-evaluates library scope under trash locks.
      TrashRepository,
    ],
    mock: [EventRepository, LoggingRepository, JobRepository, StorageRepository, OcrRepository, WebsocketRepository],
  });

  ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();
  // FL-90: locking an asset broadcasts AssetLocked so active Studio previews halt.
  ctx.getMock(EventRepository).emit.mockResolvedValue();

  if (options.resolveJobs) {
    ctx.getMock(JobRepository).queue.mockResolvedValue();
    ctx.getMock(JobRepository).queueAll.mockResolvedValue();
    ctx.getMock(JobRepository).getQueueName.mockReturnValue(QueueName.ThumbnailGeneration);
  }

  return { service, ctx };
};

type ServiceContext = ReturnType<typeof createHarness>['ctx'];

const createElevatedAuth = (user: NonNullable<Parameters<typeof factory.auth>[0]>['user']) =>
  factory.auth({ user, session: { id: factory.uuid(), hasElevatedPermission: true } });

beforeAll(async () => {
  primaryDb = await getKyselyDB();
});

describe(AssetService.name, () => {
  describe('asset retrieval (get)', () => {
    it('exposes owner tags to shared album viewers and blocks access when a Locked suppression rule matches (FL-446)', async () => {
      const { service, ctx } = createHarness();
      const { user: owner } = await ctx.newUser();
      const { user: viewer } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      const { tag: suppressedTag } = await ctx.newTag({ userId: owner.id, value: 'Medical' });
      const { tag: visibleTag } = await ctx.newTag({ userId: owner.id, value: 'Holiday' });
      await ctx.newTagAsset({ tagIds: [suppressedTag.id, visibleTag.id], assetIds: [asset.id] });

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [asset.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: viewer.id, role: AlbumUserRole.Viewer });

      const viewerAuth = factory.auth({ user: viewer });
      const initialResponse = await service.get(viewerAuth, asset.id);
      const tagNames = ('tags' in initialResponse ? initialResponse.tags : [])?.map((tag) => tag.value).toSorted();
      expect(tagNames).toEqual(['Holiday', 'Medical']);

      await ctx.database
        .insertInto('user_metadata')
        .values({
          userId: owner.id,
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: [suppressedTag.id], scope: 'visible' } } },
        } as never)
        .execute();

      await expect(service.get(viewerAuth, asset.id)).rejects.toThrow('Not found or no asset.read access');
    });

    it('rejects reading an asset owned by a different user', async () => {
      const { service, ctx } = createHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      await expect(service.get(factory.auth({ user: outsider }), asset.id)).rejects.toThrow(
        'Not found or no asset.read access',
      );
    });
  });

  describe('asset statistics (getStatistics)', () => {
    it('returns numeric counts rather than stringified values', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, fileSizeInByte: 12_345 });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(service.getStatistics(auth, {})).resolves.toEqual({ images: 1, total: 1, videos: 0 });
    });
  });

  describe('the owner’s private note (FL-2490)', () => {
    const seed = async () => {
      const { service, ctx } = createHarness();
      const { user: owner } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newExif({ assetId: asset.id, description: 'Lake' });
      const auth = factory.auth({ user: owner });
      return { service, ctx, owner, other, asset, auth };
    };

    it('is written, changed and removed by the owner, and is in no other answer', async () => {
      const { service, asset, auth } = await seed();
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: '' });
      await service.updateNote(auth, asset.id, { note: 'First' });
      await service.updateNote(auth, asset.id, { note: 'Ask Nora' });
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: 'Ask Nora' });
      expect(JSON.stringify(await service.get(auth, asset.id))).not.toContain('Ask Nora');
      await service.updateNote(auth, asset.id, { note: ' \n' });
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: '' });
    });

    it('is closed to partners, album editors, shared links and strangers', async () => {
      const { service, ctx, owner, other, asset, auth } = await seed();
      await service.updateNote(auth, asset.id, { note: 'Ask Nora' });
      const { user: stranger } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });
      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [asset.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: other.id, role: AlbumUserRole.Editor });
      const link = await ctx.get(SharedLinkRepository).create({
        key: randomBytes(50),
        type: SharedLinkType.Individual,
        userId: owner.id,
        allowUpload: true,
        assetIds: [asset.id],
      });
      // a partner sees copies in their own library, which nothing gives the note, never the owner's item itself
      const mayNotOpen = [factory.auth({ user: partner }), factory.auth({ user: stranger })];
      const mayOpen = [factory.auth({ user: other }), factory.auth({ user: { id: owner.id }, sharedLink: link })];
      for (const reader of mayOpen) {
        expect(JSON.stringify(await service.get(reader, asset.id))).not.toContain('Ask Nora');
      }
      for (const reader of [...mayOpen, ...mayNotOpen]) {
        await expect(service.getNote(reader, asset.id)).rejects.toThrow('no asset.update access');
        await expect(service.updateNote(reader, asset.id, { note: 'Mine' })).rejects.toThrow('no asset.update access');
      }
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: 'Ask Nora' });
    });

    it('opens on a Locked item only after the PIN', async () => {
      const { service, ctx, owner, auth } = await seed();
      const { asset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const open = factory.auth({ user: owner, session: { hasElevatedPermission: true } });
      await service.updateNote(open, asset.id, { note: 'Ask Nora' });
      await expect(service.getNote(open, asset.id)).resolves.toEqual({ note: 'Ask Nora' });
      await expect(service.getNote(auth, asset.id)).rejects.toThrow('no asset.update access');
      await expect(service.updateNote(auth, asset.id, { note: '' })).rejects.toThrow('no asset.update access');
    });

    it('goes along when an item’s details are copied, below the note the other one has', async () => {
      const { service, ctx, owner, asset, auth } = await seed();
      const { asset: target } = await ctx.newAsset({ ownerId: owner.id });
      await service.updateNote(auth, asset.id, { note: 'Ask Nora' });
      await service.updateNote(auth, target.id, { note: 'Print this' });
      const copy = { sourceId: asset.id, targetId: target.id };
      await service.copy(auth, copy);
      await service.copy(auth, copy);
      await expect(service.getNote(auth, target.id)).resolves.toEqual({ note: 'Print this\n\nAsk Nora' });
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: 'Ask Nora' });
    });

    it('is not overwritten from an older text', async () => {
      const { service, asset, auth } = await seed();
      const save = (from: string, note: string) => service.updateNote(auth, asset.id, { from, note });
      const conflict = 'changed in the meantime';
      await save('', 'One');
      await expect(save('', 'Other')).rejects.toThrow(conflict);
      await save('One', 'Two');
      await save('One', 'Two'); // sent again: its answer was lost
      await expect(save('One', 'Mine')).rejects.toThrow(conflict);
      await expect(save('One', '')).rejects.toThrow(conflict);
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: 'Two' });
      await save('Two', ' ');
      await save('Two', '');
      await expect(save('Two', 'Mine')).rejects.toThrow(conflict);
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: '' });
    });

    it('can be shortened, and only shortened, when merged notes made it longer than the limit', async () => {
      const { service, ctx, asset, auth } = await seed();
      const long = 'n'.repeat(150_000);
      await expect(service.updateNote(auth, asset.id, { note: long })).rejects.toThrow('at most 100000');
      await ctx.get(AssetRepository).setNote(asset.id, long);
      await expect(service.updateNote(auth, asset.id, { note: `${long}n` })).rejects.toThrow('at most 100000');
      await service.updateNote(auth, asset.id, { note: long.slice(1), from: long });
      await expect(service.getNote(auth, asset.id)).resolves.toEqual({ note: long.slice(1) });
    });

    it.each(['Locked', 'hidden by a Locked tag'])(
      'refuses to copy anything from an item that is %s to one that opens without the PIN',
      async (kind) => {
        const { service, ctx, owner, asset } = await seed();
        const visibility = kind === 'Locked' ? AssetVisibility.Locked : AssetVisibility.Timeline;
        const { asset: source } = await ctx.newAsset({ ownerId: owner.id, visibility, isFavorite: true });
        const { tag } = await ctx.newTag({ userId: owner.id, value: 'Private' });
        if (kind !== 'Locked') {
          await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [source.id] });
          await ctx.database
            .insertInto('user_metadata')
            .values({
              userId: owner.id,
              key: UserMetadataKey.Preferences,
              value: { privacy: { suppression: { tagIds: [tag.id], personIds: [], petIds: [], scope: 'owned' } } },
            } as never)
            .execute();
        }
        const open = factory.auth({ user: owner, session: { hasElevatedPermission: true } });
        const copy = () => service.copy(open, { sourceId: source.id, targetId: asset.id });
        await service.updateNote(open, source.id, { note: 'Ask Nora' });
        await expect(copy()).rejects.toThrow('A Locked copy has a private note');
        await expect(service.getNote(open, asset.id)).resolves.toEqual({ note: '' });
        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ isFavorite: false });
        await service.updateNote(open, source.id, { note: '' });
        await copy();
        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ isFavorite: true });
      },
    );
  });

  describe('copying asset metadata and relations (copy)', () => {
    it('copies album memberships from the source asset to the target asset', async () => {
      const { service, ctx } = createHarness();
      const albums = ctx.get(AlbumRepository);
      const { user } = await ctx.newUser();
      const { asset: source } = await ctx.newAsset({ ownerId: user.id });
      const { asset: target } = await ctx.newAsset({ ownerId: user.id });
      const { album } = await ctx.newAlbum({ ownerId: user.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: source.id });

      await service.copy(factory.auth({ user: { id: user.id } }), { sourceId: source.id, targetId: target.id });

      await expect(albums.getAssetIds(album.id, [source.id, target.id])).resolves.toEqual(
        new Set([source.id, target.id]),
      );
    });

    it('copies individual shared link memberships to the target asset', async () => {
      const { service, ctx } = createHarness();
      const sharedLinks = ctx.get(SharedLinkRepository);
      const { user } = await ctx.newUser();
      const { asset: source } = await ctx.newAsset({ ownerId: user.id });
      const { asset: target } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: source.id, description: 'foo' });
      await ctx.newExif({ assetId: target.id, description: 'bar' });

      const createdLink = await sharedLinks.create({
        allowUpload: false,
        key: Buffer.from('123'),
        type: SharedLinkType.Individual,
        userId: user.id,
        assetIds: [source.id],
      });

      await service.copy(factory.auth({ user: { id: user.id } }), { sourceId: source.id, targetId: target.id });

      await expect(sharedLinks.get(user.id, createdLink.id)).resolves.toEqual(
        expect.objectContaining({
          assets: [expect.objectContaining({ id: source.id }), expect.objectContaining({ id: target.id })],
        }),
      );
    });

    it('merges source and target stacks when both assets belong to distinct stacks', async () => {
      const { service, ctx } = createHarness();
      const stacks = ctx.get(StackRepository);
      const { user } = await ctx.newUser();

      const { asset: source } = await ctx.newAsset({ ownerId: user.id });
      const { asset: sourceSibling } = await ctx.newAsset({ ownerId: user.id });
      const { asset: target } = await ctx.newAsset({ ownerId: user.id });
      const { asset: targetSibling } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: source.id, description: 'foo' });
      await ctx.newExif({ assetId: sourceSibling.id, description: 'bar' });
      await ctx.newExif({ assetId: target.id, description: 'bar' });
      await ctx.newExif({ assetId: targetSibling.id, description: 'foo' });

      await ctx.newStack({ ownerId: user.id }, [source.id, sourceSibling.id]);
      const { stack: targetStack } = await ctx.newStack({ ownerId: user.id }, [target.id, targetSibling.id]);

      await service.copy(factory.auth({ user: { id: user.id } }), { sourceId: source.id, targetId: target.id });

      await expect(stacks.getById(source.id)).resolves.toEqual(undefined);

      const merged = await stacks.getById(targetStack.id);
      expect(merged).toEqual(
        expect.objectContaining({
          primaryAssetId: target.id,
          assets: expect.arrayContaining([expect.objectContaining({ id: targetSibling.id })]),
        }),
      );
      expect(merged!.assets.length).toEqual(4);
    });

    it('adds the target asset into the source asset stack when the target is unstacked', async () => {
      const { service, ctx } = createHarness();
      const stacks = ctx.get(StackRepository);
      const { user } = await ctx.newUser();

      const { asset: source } = await ctx.newAsset({ ownerId: user.id });
      const { asset: sourceSibling } = await ctx.newAsset({ ownerId: user.id });
      const { asset: target } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: source.id, description: 'foo' });
      await ctx.newExif({ assetId: sourceSibling.id, description: 'bar' });
      await ctx.newExif({ assetId: target.id, description: 'bar' });

      const { stack: sourceStack } = await ctx.newStack({ ownerId: user.id }, [source.id, sourceSibling.id]);

      await service.copy(factory.auth({ user: { id: user.id } }), { sourceId: source.id, targetId: target.id });

      const updatedStack = await stacks.getById(sourceStack.id);
      expect(updatedStack).toEqual(
        expect.objectContaining({
          primaryAssetId: source.id,
          assets: expect.arrayContaining([expect.objectContaining({ id: target.id })]),
        }),
      );
      expect(updatedStack!.assets.length).toEqual(3);
    });

    it('propagates favorite state from the source asset to the target asset', async () => {
      const { service, ctx } = createHarness();
      const assets = ctx.get(AssetRepository);
      const { user } = await ctx.newUser();

      const { asset: source } = await ctx.newAsset({ ownerId: user.id, isFavorite: true });
      const { asset: target } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: source.id, description: 'foo' });
      await ctx.newExif({ assetId: target.id, description: 'bar' });

      await service.copy(factory.auth({ user: { id: user.id } }), { sourceId: source.id, targetId: target.id });

      await expect(assets.getById(target.id)).resolves.toEqual(expect.objectContaining({ isFavorite: true }));
    });

    it('duplicates the sidecar file on disk and queues metadata extraction for the target', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const storageMock = ctx.getMock(StorageRepository);
      const jobMock = ctx.getMock(JobRepository);
      storageMock.copyFile.mockResolvedValue();

      const { user } = await ctx.newUser();
      const { asset: source } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFile({
        assetId: source.id,
        path: '/path/to/my/sidecar.xmp',
        type: AssetFileType.Sidecar,
      });

      const { asset: target } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: source.id, description: 'foo' });
      await ctx.newExif({ assetId: target.id, description: 'bar' });

      await service.copy(factory.auth({ user: { id: user.id } }), { sourceId: source.id, targetId: target.id });

      expect(storageMock.copyFile).toHaveBeenCalledWith('/path/to/my/sidecar.xmp', `${target.originalPath}.xmp`);
      expect(jobMock.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: target.id },
      });
    });
  });

  describe('asset deletion and cleanup', () => {
    it('moves a dual-scope Boards item out of Photos instead of trashing it, and keeps retries idempotent (FL-1986)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both });
      const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design }, [asset.id]);

      await expect(service.deleteAll(auth, { ids: [asset.id], libraryScope: LibraryScope.Personal })).resolves.toEqual({
        keptInBoards: [asset.id],
      });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({
        deletedAt: null,
        libraryScope: LibraryScope.Design,
      });
      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toEqual(new Set([asset.id]));

      // Replaying the same request must neither trash the Boards-only item nor re-report it for undo.
      await expect(service.deleteAll(auth, { ids: [asset.id], libraryScope: LibraryScope.Personal })).resolves.toEqual({
        keptInBoards: [],
      });
      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ deletedAt: null });
    });

    it('keeps a Live Photo still and motion video paired in Boards when removed from Photos (FL-1986)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: motionVideo } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        visibility: AssetVisibility.Archive,
      });
      const { asset: stillPhoto } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        livePhotoVideoId: motionVideo.id,
      });

      await expect(
        service.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [stillPhoto.id, motionVideo.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [stillPhoto.id, motionVideo.id] });

      for (const assetId of [stillPhoto.id, motionVideo.id]) {
        await expect(ctx.get(AssetRepository).getById(assetId)).resolves.toMatchObject({
          deletedAt: null,
          libraryScope: LibraryScope.Design,
        });
      }
    });

    it.each([AssetVisibility.Hidden, AssetVisibility.Archive])(
      'preserves a dual-scope Live Photo video requested without its still when visibility is %s (FL-1986)',
      async (visibility) => {
        const { service, ctx } = createHarness({ resolveJobs: true });
        const { user } = await ctx.newUser();
        const { asset: motionVideo } = await ctx.newAsset({
          ownerId: user.id,
          libraryScope: LibraryScope.Both,
          visibility,
        });
        const { asset: stillPhoto } = await ctx.newAsset({
          ownerId: user.id,
          libraryScope: LibraryScope.Both,
          livePhotoVideoId: motionVideo.id,
        });

        await expect(
          service.deleteAll(factory.auth({ user: { id: user.id } }), {
            ids: [motionVideo.id],
            libraryScope: LibraryScope.Personal,
          }),
        ).resolves.toEqual({ keptInBoards: [] });

        for (const assetId of [stillPhoto.id, motionVideo.id]) {
          await expect(ctx.get(AssetRepository).getById(assetId)).resolves.toMatchObject({
            deletedAt: null,
            libraryScope: LibraryScope.Both,
          });
        }
      },
    );

    it('skips trashing an asset that joined Boards after initial request classification (FL-1986)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: boardsAsset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both });
      const { asset: personalAsset } = await ctx.newAsset({ ownerId: user.id });

      await service.deleteAll(
        factory.auth({ user: { id: user.id } }),
        { ids: [boardsAsset.id, personalAsset.id] },
        true,
      );

      await expect(ctx.get(AssetRepository).getById(boardsAsset.id)).resolves.toMatchObject({ deletedAt: null });
      await expect(ctx.get(AssetRepository).getById(personalAsset.id)).resolves.toMatchObject({
        deletedAt: expect.any(Date),
      });
    });

    it('trashes a Photos-only archived Live Photo video when requested on its own (FL-1986)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: motionVideo } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      await ctx.newAsset({ ownerId: user.id, livePhotoVideoId: motionVideo.id });

      await expect(
        service.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [motionVideo.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [] });

      await expect(ctx.get(AssetRepository).getById(motionVideo.id)).resolves.toMatchObject({
        deletedAt: expect.any(Date),
      });
    });

    describe.each(['by hand', 'by a choice'])('what an item shown in the Library %s still needs (FL-2493)', (way) => {
      const setup = async (features: { descriptions: boolean; search?: boolean }) => {
        const { service, ctx } = createHarness({ resolveJobs: true });
        ctx.getMock(JobRepository).getQueueName.mockReturnValue(QueueName.ThumbnailGeneration);
        const { user } = await ctx.newUser();
        const config = structuredClone(defaults);
        const ml = config.machineLearning;
        ml.enabled = true;
        ml.imageDescription.enabled = features.descriptions;
        ml.nsfwDetection.enabled = true;
        ml.clip.enabled = features.search ?? true;
        ml.facialRecognition.enabled = false;
        ml.ocr.enabled = false;
        vi.spyOn(service as unknown as { getConfig: () => Promise<unknown> }, 'getConfig').mockResolvedValue(config);

        /** An item with its pictures, made while it was in Boards only. */
        const item = async (checked: string[], options: { type?: AssetType; seen?: boolean } = {}) => {
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            type: options.type ?? AssetType.Image,
            libraryScope: LibraryScope.Design,
            thumbhash: Buffer.from('hash'),
          });
          await ctx.newExif({ assetId: asset.id, make: 'X' });
          await ctx.newJobStatus({
            assetId: asset.id,
            metadataExtractedAt: new Date(),
            facesRecognizedAt: options.seen ? new Date() : null,
          });
          for (const type of [AssetFileType.Preview, AssetFileType.Thumbnail]) {
            await ctx.newAssetFile({ assetId: asset.id, type, path: `/${type}/${asset.id}.webp` });
          }
          const value = Object.fromEntries(checked.map((task) => [task, { status: 'success' }]));
          await ctx.database
            .insertInto('asset_metadata')
            .values({ assetId: asset.id, key: AssetMetadataKey.MlEnrichment, value: value as never })
            .execute();
          await ctx.database
            .insertInto('smart_search')
            .values({ assetId: asset.id, embedding: newEmbedding(768) })
            .execute();
          return asset.id;
        };
        const show = async (ids: string[]) => {
          const queueAll = ctx.getMock(JobRepository).queueAll;
          queueAll.mockClear();
          if (way === 'by hand') {
            await service.updateAll(factory.auth({ user: { id: user.id } }), { ids, libraryScope: LibraryScope.Both });
          } else {
            await ctx.database
              .updateTable('asset')
              .set({ libraryScope: LibraryScope.Both })
              .where('id', 'in', ids)
              .execute();
            await service.afterLibraryScopeChange(ids, user.id);
          }
          return queueAll.mock.calls.flatMap(([jobs]) => jobs);
        };
        return { item, show };
      };

      it.each([
        { descriptions: true, name: JobName.ImageDescription, done: 'description' },
        { descriptions: false, name: JobName.NsfwDetection, done: 'nsfwDetection' },
      ])('checks a photo that has its pictures and no verdict with $name', async ({ descriptions, name, done }) => {
        const { item, show } = await setup({ descriptions });
        const unchecked = await item([], { seen: true });
        const checked = await item([done], { seen: true });
        const video = await item([], { type: AssetType.Video, seen: true });
        const jobs = await show([unchecked, checked, video]);
        expect(jobs.filter((job) => job.name === name)).toEqual([{ name, data: { id: unchecked } }]);
        expect(jobs.filter((job) => 'data' in job && (job.data as { id: string }).id === checked)).toEqual([]);
      });

      it.each([
        { search: true, job: (id: string) => ({ name: JobName.SmartSearchPostprocess, data: { id } }) },
        {
          search: false,
          job: (id: string) => ({ name: JobName.ImageEnrichmentPostprocess, data: { id, description: true } }),
        },
      ])(
        'has album rules look at an item that was never in the Library, search on: $search',
        async ({ search, job }) => {
          const { item, show } = await setup({ descriptions: true, search });
          const fresh = await item(['description']);
          const known = await item(['description'], { seen: true });
          expect(await show([fresh, known])).toEqual([job(fresh)]);
        },
      );
    });

    it('omits a Live Photo video from keptInBoards while another still retains it in Photos (FL-1986)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: motionVideo } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        visibility: AssetVisibility.Hidden,
      });
      const sharedStillProps = {
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        livePhotoVideoId: motionVideo.id,
      };
      const { asset: removedStill } = await ctx.newAsset(sharedStillProps);
      const { asset: remainingStill } = await ctx.newAsset(sharedStillProps);

      await expect(
        service.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [removedStill.id, motionVideo.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [removedStill.id] });

      const assets = ctx.get(AssetRepository);
      await expect(assets.getById(motionVideo.id)).resolves.toMatchObject({ libraryScope: LibraryScope.Both });
      await expect(assets.getById(remainingStill.id)).resolves.toMatchObject({ libraryScope: LibraryScope.Both });
    });

    it('detects an asset that joined Boards mid-request and shifts it to Boards-only (FL-1986)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both });
      const assets = ctx.get(AssetRepository);

      const [storedRow] = await assets.getByIds([asset.id]);
      const getByIdsSpy = vi
        .spyOn(assets, 'getByIds')
        .mockResolvedValueOnce([{ ...storedRow, libraryScope: LibraryScope.Personal }]);

      try {
        await expect(
          service.deleteAll(factory.auth({ user: { id: user.id } }), {
            ids: [asset.id],
            libraryScope: LibraryScope.Personal,
          }),
        ).resolves.toEqual({ keptInBoards: [asset.id] });
      } finally {
        getByIdsSpy.mockRestore();
      }

      await expect(assets.getById(asset.id)).resolves.toMatchObject({
        deletedAt: null,
        libraryScope: LibraryScope.Design,
      });
    });

    it('queues deletion of derived files, sidecar, and original on permanent asset removal', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });

      const thumbPath = '/path/to/thumbnail.jpg';
      const previewPath = '/path/to/preview.jpg';
      const sidecarPath = '/path/to/sidecar.xmp';
      await Promise.all([
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: previewPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecarPath }),
      ]);

      await service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: {
          files: [thumbPath, previewPath, sidecarPath, asset.originalPath],
          removedAssetId: asset.id,
          original: expect.objectContaining({ path: asset.originalPath, ownerId: user.id, assetId: asset.id }),
        },
      });
    });

    it('dissolves a 2-asset stack when its primary asset is permanently deleted', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: primary } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: secondary } = await ctx.newAsset({ ownerId: user.id });
      const { stack, result } = await ctx.newStack({ ownerId: user.id }, [primary.id, secondary.id]);

      expect(result).toMatchObject({ primaryAssetId: primary.id });

      await service.handleAssetDeletion({ id: primary.id, deleteOnDisk: true });

      await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBe(undefined);
    });

    it('promotes a surviving member when the primary of a 3-asset stack is permanently deleted', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: primary } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });
      const { asset: third } = await ctx.newAsset({ ownerId: user.id });
      const { stack, result } = await ctx.newStack({ ownerId: user.id }, [primary.id, second.id, third.id]);

      expect(result).toMatchObject({ primaryAssetId: primary.id });

      await service.handleAssetDeletion({ id: primary.id, deleteOnDisk: true });

      const survivingStack = await ctx.get(StackRepository).getById(stack.id);
      expect(survivingStack).toBeDefined();
      expect([second.id, third.id]).toContain(survivingStack!.primaryAssetId);

      const remainingIds = await ctx.database
        .selectFrom('asset')
        .select('id')
        .where('stackId', '=', stack.id)
        .orderBy('id')
        .execute();
      expect(remainingIds).toEqual([second.id, third.id].toSorted().map((id) => ({ id })));
    });

    it('dissolves a 3-asset stack when all members are already trashed and the primary is deleted', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset: first } = await ctx.newAsset({ ownerId: user.id });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });
      const { asset: third } = await ctx.newAsset({ ownerId: user.id });
      const { stack, result } = await ctx.newStack({ ownerId: user.id }, [first.id, second.id, third.id]);

      await ctx.get(AssetRepository).updateAll([first.id, second.id, third.id], {
        deletedAt: new Date(),
        status: AssetStatus.Deleted,
      });

      expect(result).toMatchObject({ primaryAssetId: first.id });

      await service.handleAssetDeletion({ id: first.id, deleteOnDisk: true });

      await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBe(undefined);
    });

    it('deletes only generated thumbnails and previews for offline assets, sparing original and sidecar', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, isOffline: true, deletedAt: new Date() });

      const thumbPath = '/path/to/thumbnail.jpg';
      const previewPath = '/path/to/preview.jpg';
      await Promise.all([
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: previewPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: '/path/to/sidecar.xmp' }),
      ]);

      await service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [thumbPath, previewPath], removedAssetId: asset.id },
      });
    });

    it('skips deletion when an asset was restored before its deletion job executed (FL-71)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ id: asset.id });
      expect(ctx.getMock(JobRepository).queue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: JobName.FileDelete }),
      );
    });

    describe('transactional file cleanup resilience (FL-169)', () => {
      let forkDb: Kysely<DB>;

      beforeAll(async () => {
        forkDb = await getActiveForkKyselyDB();
      });

      const collectQueuedFileDeletes = (ctx: ServiceContext) =>
        ctx
          .getMock(JobRepository)
          .queue.mock.calls.flatMap(([job]) => (job.name === JobName.FileDelete ? [job.data.files] : []));

      const insertDevelopRevision = async (db: Kysely<DB>, assetId: string, ownerId: string, suffix = 'master.tif') => {
        const masterPath = `/data/develop/${assetId}-${suffix}`;
        await sql`
          INSERT INTO public.asset_develop_revision ("assetId", "ownerId", revision, recipe, "masterPath")
          VALUES (${assetId}::uuid, ${ownerId}::uuid, 1, '{}'::jsonb, ${masterPath})
        `.execute(db);
        return masterPath;
      };

      const insertRestoration = async (db: Kysely<DB>, assetId: string, ownerId: string) => {
        const resultPath = `/data/restorations/${assetId}-result.jpg`;
        const previewAfterPath = `/data/restorations/${assetId}-after.jpg`;
        await sql`
          INSERT INTO public.asset_restoration
            ("assetId", "ownerId", revision, mode, workload, "destinationKind", "destinationName", "sourceType",
             "sourceChecksum", "sourceWidth", "sourceHeight", "previewRegion", "resultPath", "previewAfterPath")
          VALUES (${assetId}::uuid, ${ownerId}::uuid, 1, 'restore', 'restoration', 'local', 'This server', 'IMAGE',
             ${randomBytes(20)}, 100, 100, '{}'::jsonb, ${resultPath}, ${previewAfterPath})
        `.execute(db);
        return [resultPath, previewAfterPath] as const;
      };

      it('retains the asset when queuing file cleanup fails and completes deletion on retry', async () => {
        const { service, ctx } = createHarness({ db: forkDb });
        const queueMock = ctx.getMock(JobRepository).queue;
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const thumbPath = `/path/to/${asset.id}-thumbnail.jpg`;
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbPath });

        queueMock.mockRejectedValueOnce(new Error('queue database unavailable'));

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).rejects.toThrow(
          'queue database unavailable',
        );
        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ id: asset.id });

        queueMock.mockResolvedValue();
        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );

        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toBeUndefined();
        expect(collectQueuedFileDeletes(ctx).at(-1)).toEqual([thumbPath, asset.originalPath]);
      });

      it('commits asset removal before broadcasting the AssetDelete event', async () => {
        const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const observedOnEmit: unknown[] = [];

        ctx.getMock(EventRepository).emit.mockImplementation(async (...args) => {
          if (args[0] === 'AssetDelete') {
            // Query via a separate pool connection so only committed state is visible.
            const row = await forkDb.selectFrom('asset').select('id').where('id', '=', asset.id).executeTakeFirst();
            observedOnEmit.push(row);
          }
        });

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );
        expect(observedOnEmit).toEqual([undefined]);
      });

      it('still commits removal and queues file deletion if a post-removal event listener rejects', async () => {
        const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
        ctx.getMock(EventRepository).emit.mockRejectedValue(new Error('listener failed'));
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );
        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toBeUndefined();
        expect(collectQueuedFileDeletes(ctx)).toEqual([[asset.originalPath]]);
      });

      it('holds advisory path locks until commit so an early FileDelete worker still removes the file', async () => {
        const { service, ctx } = createHarness({ db: forkDb });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const unlinkFn = vi.fn(async () => {});
        let earlyWorkerResult: Promise<{ deleted: boolean; references: number }> | undefined;

        ctx.getMock(JobRepository).queue.mockImplementation(async (job) => {
          if (job.name !== JobName.FileDelete) {
            return;
          }
          // Simulate a worker starting file cleanup before the deletion transaction commits.
          const tracker = { finished: false };
          earlyWorkerResult = new PhysicalFileRepository(forkDb)
            .deleteUnreferencedPath(asset.originalPath, unlinkFn, { removedAssetId: job.data.removedAssetId })
            .finally(() => {
              tracker.finished = true;
            });

          for (let attempt = 0; attempt < 100 && !tracker.finished; attempt++) {
            const { rows } = await sql<{ waiting: number }>`
              SELECT count(*)::int AS waiting FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            `.execute(forkDb);
            if (rows[0].waiting > 0) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        });

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );
        await expect(earlyWorkerResult).resolves.toEqual({ deleted: true, references: 0 });
        expect(unlinkFn).toHaveBeenCalledOnce();
      });

      it('preserves an original file on disk when another asset still references the same path', async () => {
        const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        await ctx.newAsset({ ownerId: user.id, originalPath: asset.originalPath });

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );

        expect(collectQueuedFileDeletes(ctx)).toEqual([[asset.originalPath]]);
        const unlinkFn = vi.fn(async () => {});
        await expect(
          new PhysicalFileRepository(forkDb).deleteUnreferencedPath(asset.originalPath, unlinkFn),
        ).resolves.toMatchObject({ deleted: false });
        expect(unlinkFn).not.toHaveBeenCalled();
      });

      it('spares every queued file when the deletion transaction rolls back after queuing cleanup', async () => {
        const { service, ctx } = createHarness({ db: forkDb });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const thumbPath = `/path/to/${asset.id}-thumbnail.jpg`;
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbPath });
        const developPath = await insertDevelopRevision(forkDb, asset.id, user.id);

        let capturedPayload: { files: Array<string | null | undefined>; removedAssetId?: string } | undefined;
        ctx.getMock(JobRepository).queue.mockImplementation((job) => {
          if (job.name !== JobName.FileDelete) {
            return Promise.resolve();
          }
          capturedPayload = job.data;
          return Promise.reject(new Error('commit failed'));
        });

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).rejects.toThrow(
          'commit failed',
        );

        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ id: asset.id });
        expect(capturedPayload?.removedAssetId).toBe(asset.id);
        expect(capturedPayload?.files).toEqual(expect.arrayContaining([thumbPath, developPath, asset.originalPath]));

        const physicalFiles = new PhysicalFileRepository(forkDb);
        const unlinkFn = vi.fn(async () => {});
        for (const filePath of capturedPayload!.files as string[]) {
          await expect(
            physicalFiles.deleteUnreferencedPath(filePath, unlinkFn, {
              removedAssetId: capturedPayload!.removedAssetId,
            }),
          ).resolves.toMatchObject({ deleted: false });
        }
        expect(unlinkFn).not.toHaveBeenCalled();
      });

      it('releases restoration and develop revision outputs once their asset row is removed', async () => {
        const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const restorationPaths = await insertRestoration(forkDb, asset.id, user.id);
        const developPath = await insertDevelopRevision(forkDb, asset.id, user.id);

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );

        const [queuedPaths] = collectQueuedFileDeletes(ctx);
        expect(queuedPaths).toEqual(expect.arrayContaining([...restorationPaths, developPath, asset.originalPath]));

        const remainingRevisions = await sql`
          SELECT 1 FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid
        `.execute(forkDb);
        expect(remainingRevisions.rows).toEqual([]);

        const unlinkFn = vi.fn(async () => {});
        for (const outputPath of [...restorationPaths, developPath]) {
          await expect(
            new PhysicalFileRepository(forkDb).deleteUnreferencedPath(outputPath, unlinkFn, {
              removedAssetId: asset.id,
            }),
          ).resolves.toEqual({ deleted: true, references: 0 });
        }
      });

      describe('stacks and storage moves concurrency (FL-179)', () => {
        // Assign distinct paths per asset so path-based move lookups never collide across fixtures.
        const uniqueOriginalPath = () => `/data/library/${randomUUID()}.jpg`;

        const insertMoveHistory = async (assetId: string, oldPath: string, newPath: string) => {
          const { id } = await forkDb
            .insertInto('move_history')
            .values({ entityId: assetId, pathType: AssetPathType.Original, oldPath, newPath })
            .returning('id')
            .executeTakeFirstOrThrow();
          return id;
        };

        const queryMoveHistoryIds = (assetId: string) =>
          forkDb.selectFrom('move_history').select('id').where('entityId', '=', assetId).execute();

        const awaitLockWaiters = async (kind: 'advisory' | 'any', minCount = 1) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const { rows } = await sql<{ waiting: number }>`
              SELECT count(*)::int AS waiting FROM pg_locks
              WHERE NOT granted AND (${kind} = 'any' OR locktype = 'advisory')
                AND (database IS NULL OR database = (SELECT oid FROM pg_database WHERE datname = current_database()))
            `.execute(forkDb);
            if (rows[0].waiting >= minCount) {
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error(`nothing waited for a ${kind} lock`);
        };

        const awaitPathLockWaiter = () => awaitLockWaiters('advisory');

        const noopAsync = () => Promise.resolve();
        const acceptRename = () => Promise.resolve(true);

        const createOriginalMoveRequest = (
          asset: { id: string; originalPath: string },
          moveId: string,
          targetPath: string,
        ) => ({
          moveId,
          assetId: asset.id,
          pathType: AssetPathType.Original,
          from: asset.originalPath,
          source: asset.originalPath,
          to: targetPath,
        });

        const holdTransactionLock = async (acquireLock: (tx: Kysely<DB>) => Promise<unknown>) => {
          const acquired = Promise.withResolvers<void>();
          const releaseGate = Promise.withResolvers<void>();
          const txCompletion = forkDb.transaction().execute(async (tx) => {
            await acquireLock(tx);
            acquired.resolve();
            await releaseGate.promise;
          });
          await acquired.promise;
          return async () => {
            releaseGate.resolve();
            await txCompletion;
          };
        };

        const insertPhysicalOriginal = async (path: string, canonicalAssetId: string | null) => {
          const { id } = await forkDb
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

        const linkPhysicalOriginal = async (assetIds: string[], physicalFileId: string) => {
          await forkDb
            .updateTable('asset')
            .set({ physicalOriginalFileId: physicalFileId })
            .where('id', 'in', assetIds)
            .execute();
        };

        it('keeps the stack unchanged when removal rolls back and updates it once a retry commits', async () => {
          const { service, ctx } = createHarness({ db: forkDb });
          const queueMock = ctx.getMock(JobRepository).queue;
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          const { asset: companion } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, companion.id]);

          queueMock.mockImplementation((job) =>
            job.name === JobName.FileDelete ? Promise.reject(new Error('commit failed')) : Promise.resolve(),
          );

          await expect(service.handleAssetDeletion({ id: primary.id, deleteOnDisk: true })).rejects.toThrow(
            'commit failed',
          );
          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toMatchObject({
            primaryAssetId: primary.id,
          });
          await expect(ctx.get(AssetRepository).getById(companion.id)).resolves.toMatchObject({ stackId: stack.id });

          queueMock.mockResolvedValue();
          await expect(service.handleAssetDeletion({ id: primary.id, deleteOnDisk: true })).resolves.toBe(
            JobStatus.Success,
          );
          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBeUndefined();
          await expect(ctx.get(AssetRepository).getById(companion.id)).resolves.toMatchObject({ stackId: null });
        });

        it('dissolves the stack when deleting a non-primary member leaves only the primary', async () => {
          const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { asset: member } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id]);

          await expect(service.handleAssetDeletion({ id: member.id, deleteOnDisk: true })).resolves.toBe(
            JobStatus.Success,
          );
          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBeUndefined();
        });

        it('retains the stack and primary when deleting a member leaves two other assets', async () => {
          const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { asset: member } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          const { asset: third } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id, third.id]);

          await expect(service.handleAssetDeletion({ id: member.id, deleteOnDisk: true })).resolves.toBe(
            JobStatus.Success,
          );
          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toMatchObject({
            primaryAssetId: primary.id,
          });
        });

        it('queues deletion for a pending move target and staging file, and clears move history', async () => {
          const { service, ctx } = createHarness({ db: forkDb, resolveJobs: true });
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          const destinationPath = `/data/library/${asset.id}-moved.jpg`;
          const moveId = await insertMoveHistory(asset.id, asset.originalPath, destinationPath);

          await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
            JobStatus.Success,
          );

          expect(collectQueuedFileDeletes(ctx)).toEqual([
            [asset.originalPath, destinationPath, `${destinationPath}.${moveId}.moving`],
          ]);
          await expect(queryMoveHistoryIds(asset.id)).resolves.toEqual([]);
        });

        it('executes file rename and database path persistence atomically via moveFile', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const targetPath = `/data/library/${asset.id}-template.jpg`;
          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);
          const hooks = { rename: vi.fn(acceptRename), finish: vi.fn(noopAsync), undo: vi.fn(noopAsync) };

          await expect(
            ctx.get(AssetRepository).moveFile(createOriginalMoveRequest(asset, moveId, targetPath), hooks),
          ).resolves.toBe('moved');

          await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({
            originalPath: targetPath,
          });
          await expect(queryMoveHistoryIds(asset.id)).resolves.toEqual([]);
          expect(hooks.rename).toHaveBeenCalledOnce();
          expect(hooks.finish).toHaveBeenCalledOnce();
          expect(hooks.undo).not.toHaveBeenCalled();
        });

        it('aborts moveFile cleanly without renaming when the asset was removed or its path changed', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset: deletedAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { asset: staleAsset } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });

          const deletedTarget = `/data/library/${deletedAsset.id}-t.jpg`;
          const staleTarget = `/data/library/${staleAsset.id}-t.jpg`;
          const deletedMoveId = await insertMoveHistory(deletedAsset.id, deletedAsset.originalPath, deletedTarget);
          const staleMoveId = await insertMoveHistory(staleAsset.id, '/data/library/earlier.jpg', staleTarget);

          await assets.remove({ id: deletedAsset.id });
          const renameSpy = vi.fn(acceptRename);

          await expect(
            assets.moveFile(createOriginalMoveRequest(deletedAsset, deletedMoveId, deletedTarget), {
              rename: renameSpy,
              finish: noopAsync,
              undo: noopAsync,
            }),
          ).resolves.toBe('removed');

          await expect(
            assets.moveFile(
              {
                moveId: staleMoveId,
                assetId: staleAsset.id,
                pathType: AssetPathType.Original,
                from: '/data/library/earlier.jpg',
                source: '/data/library/earlier.jpg',
                to: staleTarget,
              },
              { rename: renameSpy, finish: noopAsync, undo: noopAsync },
            ),
          ).resolves.toBe('changed');

          expect(renameSpy).not.toHaveBeenCalled();
          await expect(assets.getById(staleAsset.id)).resolves.toMatchObject({
            originalPath: staleAsset.originalPath,
          });
          await expect(queryMoveHistoryIds(deletedAsset.id)).resolves.toEqual([]);
          await expect(queryMoveHistoryIds(staleAsset.id)).resolves.toEqual([]);
        });

        it('updates every asset and physical_file record sharing a moved original path', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { asset: sharer } = await ctx.newAsset({ ownerId: user.id, originalPath: primary.originalPath });
          const physicalId = await insertPhysicalOriginal(primary.originalPath, primary.id);
          await linkPhysicalOriginal([primary.id, sharer.id], physicalId);

          const targetPath = `/data/library/${primary.id}-shared.jpg`;
          const moveId = await insertMoveHistory(primary.id, primary.originalPath, targetPath);

          await expect(
            assets.moveFile(createOriginalMoveRequest(primary, moveId, targetPath), {
              rename: acceptRename,
              finish: noopAsync,
              undo: noopAsync,
            }),
          ).resolves.toBe('moved');

          await expect(assets.getById(sharer.id)).resolves.toMatchObject({ originalPath: targetPath });
          const physicalRow = await forkDb
            .selectFrom('physical_file')
            .select('path')
            .where('id', '=', physicalId)
            .executeTakeFirstOrThrow();
          expect(physicalRow.path).toBe(targetPath);
        });

        it('invokes undo and keeps the move record when persisting the new path fails', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const targetPath = `/data/library/${asset.id}-taken.jpg`;
          const physicalId = await insertPhysicalOriginal(asset.originalPath, asset.id);
          await linkPhysicalOriginal([asset.id], physicalId);

          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);
          const hooks = {
            rename: vi.fn(async () => {
              // Claim targetPath in physical_file right after rename so the DB update hits a uniqueness conflict.
              await insertPhysicalOriginal(targetPath, null);
              return true;
            }),
            finish: vi.fn(noopAsync),
            undo: vi.fn(noopAsync),
          };

          await expect(assets.moveFile(createOriginalMoveRequest(asset, moveId, targetPath), hooks)).rejects.toThrow();

          expect(hooks.undo).toHaveBeenCalledOnce();
          expect(hooks.finish).not.toHaveBeenCalled();
          await expect(assets.getById(asset.id)).resolves.toMatchObject({ originalPath: asset.originalPath });
          await expect(queryMoveHistoryIds(asset.id)).resolves.toEqual([{ id: moveId }]);
        });

        // FL-1333: a move must never overwrite a path already named by another asset or physical file record.
        it.each([
          { label: "another photo's original", usePhysicalRecord: false },
          { label: 'another physical file', usePhysicalRecord: true },
        ])('refuses to move onto a destination claimed by $label (FL-1333)', async ({ usePhysicalRecord }) => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const targetPath = `/data/library/${asset.id}-named.jpg`;
          const { asset: occupant } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: usePhysicalRecord ? uniqueOriginalPath() : targetPath,
          });
          if (usePhysicalRecord) {
            await insertPhysicalOriginal(targetPath, occupant.id);
          }

          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);
          const hooks = { rename: vi.fn(acceptRename), finish: vi.fn(noopAsync), undo: vi.fn(noopAsync) };

          await expect(assets.moveFile(createOriginalMoveRequest(asset, moveId, targetPath), hooks)).resolves.toBe(
            'taken',
          );

          expect(hooks.rename).not.toHaveBeenCalled();
          expect(hooks.undo).not.toHaveBeenCalled();
          await expect(assets.getById(asset.id)).resolves.toMatchObject({ originalPath: asset.originalPath });
          await expect(assets.getById(occupant.id)).resolves.toMatchObject({ originalPath: occupant.originalPath });
          await expect(queryMoveHistoryIds(asset.id)).resolves.toEqual([{ id: moveId }]);
        });

        it("permits moving onto a path referenced only by the asset's own physical file", async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const targetPath = `/data/library/${asset.id}-own.jpg`;
          const physicalId = await insertPhysicalOriginal(targetPath, asset.id);
          await linkPhysicalOriginal([asset.id], physicalId);

          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);

          await expect(
            assets.moveFile(createOriginalMoveRequest(asset, moveId, targetPath), {
              rename: acceptRename,
              finish: noopAsync,
              undo: noopAsync,
            }),
          ).resolves.toBe('moved');

          await expect(assets.getById(asset.id)).resolves.toMatchObject({ originalPath: targetPath });
          await expect(queryMoveHistoryIds(asset.id)).resolves.toEqual([]);
        });

        it('blocks a concurrent removal until an in-progress move finishes, then deletes at the new path', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          const targetPath = `/data/library/${asset.id}-racing.jpg`;
          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);

          const renameEntered = Promise.withResolvers<void>();
          const renameGate = Promise.withResolvers<void>();

          const movePromise = assets.moveFile(createOriginalMoveRequest(asset, moveId, targetPath), {
            rename: async () => {
              renameEntered.resolve();
              await renameGate.promise;
              return true;
            },
            finish: noopAsync,
            undo: noopAsync,
          });
          await renameEntered.promise;

          const queuedLists: string[][] = [];
          const removePromise = assets.remove(
            { id: asset.id },
            {
              files: (removed) => [
                removed.originalPath,
                ...removed.pendingMoves.flatMap((move) => [move.oldPath, move.newPath]),
              ],
              queue: (files) => {
                queuedLists.push(files);
                return Promise.resolve();
              },
            },
          );

          await awaitPathLockWaiter();
          renameGate.resolve();

          await expect(movePromise).resolves.toBe('moved');
          await expect(removePromise).resolves.toMatchObject({ originalPath: targetPath, pendingMoves: [] });
          expect(queuedLists).toEqual([[targetPath]]);
          await expect(assets.getById(asset.id)).resolves.toBeUndefined();
        });

        it('retries removal instead of deadlocking when a move is recorded beneath an active remove', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          // Lexicographically precedes /data/library/... so the move acquires targetPath before asset.originalPath.
          const targetPath = `/0-moved/${asset.id}.jpg`;

          const releaseAssetRow = await holdTransactionLock((tx) =>
            tx.selectFrom('asset').select('id').where('id', '=', asset.id).forUpdate().execute(),
          );

          const queuedLists: string[][] = [];
          const removePromise = assets.remove(
            { id: asset.id },
            {
              files: (removed) => [
                removed.originalPath,
                ...removed.pendingMoves.flatMap((move) => [move.oldPath, move.newPath]),
              ],
              queue: (files) => {
                queuedLists.push(files);
                return Promise.resolve();
              },
            },
          );
          await awaitLockWaiters('any');

          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);
          const movePromise = assets.moveFile(createOriginalMoveRequest(asset, moveId, targetPath), {
            rename: acceptRename,
            finish: noopAsync,
            undo: noopAsync,
          });
          await awaitPathLockWaiter();
          await releaseAssetRow();

          await expect(movePromise).resolves.toBe('moved');
          await expect(removePromise).resolves.toMatchObject({ originalPath: targetPath, pendingMoves: [] });
          expect(queuedLists).toEqual([[targetPath]]);
        });

        it('acquires stack locks before asset locks during bulk user deletion to match single removal ordering', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { asset: member } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id]);

          const releaseStackRow = await holdTransactionLock((tx) =>
            tx.selectFrom('stack').select('id').where('id', '=', stack.id).forUpdate().execute(),
          );

          const bulkDeletePromise = assets.deleteAll(user.id);
          await awaitLockWaiters('any');

          // Because bulk deletion is blocked on the stack lock first, the asset row must still be lockable nowait.
          await expect(
            forkDb
              .transaction()
              .execute((tx) =>
                sql`SELECT id FROM public.asset WHERE id = ${primary.id}::uuid FOR UPDATE NOWAIT`.execute(tx),
              ),
          ).resolves.toBeDefined();

          await releaseStackRow();

          await expect(bulkDeletePromise).resolves.toHaveLength(2);
          await expect(assets.getById(primary.id)).resolves.toBeUndefined();
        });

        it('updates the Frameleaf physical_file mapping to the moved path so later removal deletes there', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: uniqueOriginalPath(),
            deletedAt: new Date(),
          });
          const physicalId = await insertPhysicalOriginal(asset.originalPath, asset.id);
          await linkPhysicalOriginal([asset.id], physicalId);

          const targetPath = `/data/library/${asset.id}-mapped.jpg`;
          const moveId = await insertMoveHistory(asset.id, asset.originalPath, targetPath);

          await expect(
            assets.moveFile(createOriginalMoveRequest(asset, moveId, targetPath), {
              rename: acceptRename,
              finish: noopAsync,
              undo: noopAsync,
            }),
          ).resolves.toBe('moved');

          const mappedRows = await forkDb
            .selectFrom('physical_file')
            .select('path')
            .where('id', '=', physicalId)
            .execute();
          expect(mappedRows).toEqual([{ path: targetPath }]);

          const queuedLists: string[][] = [];
          await expect(
            assets.remove(
              { id: asset.id },
              {
                files: (removed) => [removed.originalPath],
                queue: (files) => {
                  queuedLists.push(files);
                  return Promise.resolve();
                },
              },
            ),
          ).resolves.toMatchObject({ originalPath: targetPath });
          expect(queuedLists).toEqual([[targetPath]]);
        });

        it('repoints all assets referencing the same original path even without a linking physical_file row', async () => {
          const { ctx } = createHarness({ db: forkDb });
          const assets = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset: first } = await ctx.newAsset({ ownerId: user.id, originalPath: uniqueOriginalPath() });
          const { asset: second } = await ctx.newAsset({ ownerId: user.id, originalPath: first.originalPath });

          const targetPath = `/data/library/${first.id}-unlinked.jpg`;
          const moveId = await insertMoveHistory(first.id, first.originalPath, targetPath);

          await expect(
            assets.moveFile(createOriginalMoveRequest(first, moveId, targetPath), {
              rename: acceptRename,
              finish: noopAsync,
              undo: noopAsync,
            }),
          ).resolves.toBe('moved');

          await expect(assets.getById(second.id)).resolves.toMatchObject({ originalPath: targetPath });
        });

        const createTemplateHarness = (template: string) => {
          const { sut: templateService, ctx } = newMediumService(StorageTemplateService, {
            database: forkDb,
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
          const templateConfig = structuredClone(defaults);
          templateConfig.storageTemplate.enabled = true;
          templateConfig.storageTemplate.template = template;
          templateService.onConfigInit({ newConfig: templateConfig });
          vi.spyOn(templateService, 'getConfig').mockResolvedValue(templateConfig);
          const database = ctx.getMock(DatabaseRepository);
          database.withLock.mockImplementation((_lock, callback) => callback());
          // FL-2223: the move takes the asset's sidecar lock inside the migration lock
          database.withAssetSidecarSessionLock.mockImplementation((_assetId, callback) => callback(undefined as never));
          return { templateService, ctx };
        };

        const withTempTemplateEnv = async (
          template: string,
          prefix: string,
          run: (env: ReturnType<typeof createTemplateHarness> & { mediaDir: string }) => Promise<void>,
        ) => {
          const mediaDir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
          StorageCore.reset();
          StorageCore.setMediaLocation(mediaDir);
          try {
            await run({ mediaDir, ...createTemplateHarness(template) });
          } finally {
            StorageCore.reset();
            await rm(mediaDir, { recursive: true, force: true });
          }
        };

        it.each([
          { claimant: 'another photo', reason: 'its record' },
          { claimant: 'a file with no record', reason: 'the file that is there' },
        ])(
          'preserves both files when colliding moves target one path and $claimant claims it first ($reason blocks overwrite) (FL-1333)',
          async ({ claimant }) => {
            await withTempTemplateEnv(
              'same-name/{{filename}}',
              'frameleaf-same-name-',
              async ({ mediaDir, templateService, ctx }) => {
                const { user } = await ctx.newUser();
                const uploadDir = join(mediaDir, 'upload', user.id, 'ab', 'cd');
                await mkdir(uploadDir, { recursive: true });

                const createdPhotos: { id: string; originalPath: string; payload: Buffer }[] = [];
                for (const payload of [Buffer.from('the first photo'), Buffer.from('a second, different photo')]) {
                  const originalPath = join(uploadDir, `${randomUUID()}.jpg`);
                  await writeFile(originalPath, payload);
                  const { asset } = await ctx.newAsset({
                    ownerId: user.id,
                    originalPath,
                    originalFileName: 'IMG_0001.jpg',
                    checksum: createHash('sha1').update(payload).digest(),
                  });
                  await ctx.newExif({ assetId: asset.id, fileSizeInByte: payload.length });
                  createdPhotos.push({ id: asset.id, originalPath, payload });
                }

                const [firstPhoto, secondPhoto] = createdPhotos;
                const targetStem = join(
                  StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
                  'same-name',
                  'IMG_0001',
                );
                const targetFile = `${targetStem}.jpg`;

                const assets = ctx.get(AssetRepository);
                const realPathCheck = assets.isPathNamedByOthers.bind(assets);
                let pausedOnce = false;
                const checkReached = Promise.withResolvers<void>();
                const claimDone = Promise.withResolvers<void>();

                vi.spyOn(assets, 'isPathNamedByOthers').mockImplementation(async (assetId, candidatePath, kysely) => {
                  const isTaken = await realPathCheck(assetId, candidatePath, kysely);
                  if (candidatePath === targetFile && !kysely && !pausedOnce) {
                    pausedOnce = true;
                    checkReached.resolve();
                    await claimDone.promise;
                  }
                  return isTaken;
                });

                const strayContent = Buffer.from('a file no record names');
                const claimTarget = async () => {
                  if (claimant === 'another photo') {
                    await templateService.handleMigrationSingle({ id: firstPhoto.id });
                    return;
                  }
                  await mkdir(dirname(targetStem), { recursive: true });
                  await writeFile(targetFile, strayContent, { flag: 'wx' });
                };

                await Promise.all([
                  templateService.handleMigrationSingle({ id: secondPhoto.id }),
                  checkReached.promise.then(claimTarget).finally(() => claimDone.resolve()),
                ]);

                const readAssetPath = async (id: string) => (await assets.getById(id))?.originalPath;
                const expectedAtTarget = claimant === 'another photo' ? firstPhoto.payload : strayContent;

                await expect(readFile(targetFile)).resolves.toEqual(expectedAtTarget);
                await expect(readAssetPath(secondPhoto.id)).resolves.toBe(secondPhoto.originalPath);
                await expect(readFile(secondPhoto.originalPath)).resolves.toEqual(secondPhoto.payload);
                await expect(queryMoveHistoryIds(secondPhoto.id)).resolves.toHaveLength(1);

                if (claimant === 'another photo') {
                  await expect(readAssetPath(firstPhoto.id)).resolves.toBe(targetFile);
                  const conflictWarnings = ctx
                    .getMock(LoggingRepository)
                    .warn.mock.calls.filter(([message]) => message.includes('another record names'));
                  expect(conflictWarnings).toHaveLength(1);
                  expect(conflictWarnings[0][0]).toContain(targetFile);
                }

                // Subsequent migration run resolves the collision with the +1 suffix.
                await expect(templateService.handleMigrationSingle({ id: secondPhoto.id })).resolves.toBe(
                  JobStatus.Success,
                );
                await expect(readAssetPath(secondPhoto.id)).resolves.toBe(`${targetStem}+1.jpg`);
                await expect(readFile(targetFile)).resolves.toEqual(expectedAtTarget);
                await expect(readFile(`${targetStem}+1.jpg`)).resolves.toEqual(secondPhoto.payload);

                const migrated = claimant === 'another photo' ? createdPhotos : [secondPhoto];
                for (const photo of migrated) {
                  await expect(readFile(photo.originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
                  await expect(queryMoveHistoryIds(photo.id)).resolves.toEqual([]);
                }
              },
            );
          },
        );

        it.each([
          { hasMoveRecord: true, label: 'with its recorded move' },
          { hasMoveRecord: false, label: 'without a recorded move' },
        ])(
          'completes a previously interrupted move left under two links, $label (FL-1333)',
          async ({ hasMoveRecord }) => {
            await withTempTemplateEnv(
              'leftover/{{filename}}',
              'frameleaf-leftover-name-',
              async ({ mediaDir, templateService, ctx }) => {
                const { user } = await ctx.newUser();
                const uploadDir = join(mediaDir, 'upload', user.id, 'ab', 'cd');
                await mkdir(uploadDir, { recursive: true });

                const payload = Buffer.from('the only photo');
                const originalPath = join(uploadDir, `${randomUUID()}.jpg`);
                await writeFile(originalPath, payload);

                const { asset } = await ctx.newAsset({
                  ownerId: user.id,
                  originalPath,
                  originalFileName: 'IMG_0001.jpg',
                  checksum: createHash('sha1').update(payload).digest(),
                });
                await ctx.newExif({ assetId: asset.id, fileSizeInByte: payload.length });

                const templatePath = join(
                  StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
                  'leftover',
                  'IMG_0001.jpg',
                );
                await mkdir(dirname(templatePath), { recursive: true });
                await link(originalPath, templatePath);

                if (hasMoveRecord) {
                  await insertMoveHistory(asset.id, originalPath, templatePath);
                }

                await expect(templateService.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

                await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({
                  originalPath: templatePath,
                });
                await expect(readFile(templatePath)).resolves.toEqual(payload);
                expect((await stat(templatePath)).nlink).toBe(1);
                await expect(stat(originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
                await expect(stat(templatePath.replace('.jpg', '+1.jpg'))).rejects.toMatchObject({ code: 'ENOENT' });
                await expect(queryMoveHistoryIds(asset.id)).resolves.toEqual([]);
              },
            );
          },
        );

        it.each([
          { withPhysicalFiles: false, label: 'without physical files' },
          { withPhysicalFiles: true, label: 'each with its own physical file' },
        ])(
          'retains distinct template paths for two assets whose originals are hard links of one file, $label (FL-1333)',
          async ({ withPhysicalFiles }) => {
            await withTempTemplateEnv(
              'linked/{{filename}}',
              'frameleaf-linked-photos-',
              async ({ mediaDir, templateService, ctx }) => {
                const { user } = await ctx.newUser();
                const payload = Buffer.from('one file, two photos');
                const targetStem = join(
                  StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
                  'linked',
                  'IMG_0001',
                );
                const placedPath = `${targetStem}.jpg`;

                await mkdir(dirname(targetStem), { recursive: true });
                await writeFile(placedPath, payload);

                const uploadDir = join(mediaDir, 'upload', user.id, 'ab', 'cd');
                await mkdir(uploadDir, { recursive: true });
                const linkedPath = join(uploadDir, `${randomUUID()}.jpg`);
                await link(placedPath, linkedPath);

                const records: { id: string; originalPath: string }[] = [];
                for (const originalPath of [placedPath, linkedPath]) {
                  const { asset } = await ctx.newAsset({
                    ownerId: user.id,
                    originalPath,
                    originalFileName: 'IMG_0001.jpg',
                    checksum: createHash('sha1').update(payload).update(originalPath).digest(),
                  });
                  await ctx.newExif({ assetId: asset.id, fileSizeInByte: payload.length });
                  if (withPhysicalFiles) {
                    const physicalId = await insertPhysicalOriginal(originalPath, asset.id);
                    await linkPhysicalOriginal([asset.id], physicalId);
                  }
                  records.push({ id: asset.id, originalPath });
                }

                const [placedAsset, linkedAsset] = records;
                for (const item of [linkedAsset, placedAsset]) {
                  await expect(templateService.handleMigrationSingle({ id: item.id })).resolves.toBe(JobStatus.Success);
                }

                const assets = ctx.get(AssetRepository);
                const readAssetPath = async (id: string) => (await assets.getById(id))?.originalPath;

                await expect(readAssetPath(placedAsset.id)).resolves.toBe(placedPath);
                await expect(readFile(placedPath)).resolves.toEqual(payload);

                const relocatedPath = await readAssetPath(linkedAsset.id);
                expect(relocatedPath).toBe(`${targetStem}+1.jpg`);
                await expect(readFile(relocatedPath!)).resolves.toEqual(payload);
                expect((await stat(placedPath)).nlink).toBe(2);

                if (withPhysicalFiles) {
                  const physicalRows = await forkDb
                    .selectFrom('physical_file')
                    .select('path')
                    .where('canonicalAssetId', 'in', [placedAsset.id, linkedAsset.id])
                    .execute();
                  expect(new Set(physicalRows.map((row) => row.path))).toEqual(new Set([placedPath, relocatedPath]));
                }
              },
            );
          },
        );

        it("never treats another photo's path as the source for a kept move whose original vanished (FL-1333)", async () => {
          await withTempTemplateEnv(
            'kept/{{filename}}',
            'frameleaf-kept-move-',
            async ({ mediaDir, templateService, ctx }) => {
              const { user } = await ctx.newUser();
              const payload = Buffer.from('one file, two photos, one name left');
              const targetStem = join(
                StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
                'kept',
                'IMG_0001',
              );
              const targetFile = `${targetStem}.jpg`;

              await mkdir(dirname(targetStem), { recursive: true });
              await writeFile(targetFile, payload);

              const uploadDir = join(mediaDir, 'upload', user.id, 'ab', 'cd');
              await mkdir(uploadDir, { recursive: true });
              const firstPath = join(uploadDir, `${randomUUID()}.jpg`);
              await link(targetFile, firstPath);

              const { asset: firstAsset } = await ctx.newAsset({
                ownerId: user.id,
                originalPath: firstPath,
                originalFileName: 'IMG_0001.jpg',
                checksum: createHash('sha1').update(payload).digest(),
              });
              await ctx.newExif({ assetId: firstAsset.id, fileSizeInByte: payload.length });

              const { asset: secondAsset } = await ctx.newAsset({
                ownerId: user.id,
                originalPath: targetFile,
                originalFileName: 'IMG_0001.jpg',
                checksum: createHash('sha1').update(payload).update('b').digest(),
              });
              await ctx.newExif({ assetId: secondAsset.id, fileSizeInByte: payload.length });

              const moveId = await insertMoveHistory(firstAsset.id, firstPath, targetFile);
              await rm(firstPath);

              await expect(templateService.handleMigrationSingle({ id: firstAsset.id })).resolves.toBe(
                JobStatus.Success,
              );

              const assets = ctx.get(AssetRepository);
              const readAssetPath = async (id: string) => (await assets.getById(id))?.originalPath;

              await expect(readFile(targetFile)).resolves.toEqual(payload);
              await expect(readAssetPath(secondAsset.id)).resolves.toBe(targetFile);
              await expect(readAssetPath(firstAsset.id)).resolves.toBe(firstPath);
              await expect(stat(`${targetStem}+1.jpg`)).rejects.toMatchObject({ code: 'ENOENT' });
              await expect(queryMoveHistoryIds(firstAsset.id)).resolves.toEqual([{ id: moveId }]);

              const conflictWarnings = ctx
                .getMock(LoggingRepository)
                .warn.mock.calls.filter(([message]) => message.includes('another record names'));
              expect(conflictWarnings).toHaveLength(1);
              expect(conflictWarnings[0][0]).toContain(`another record names ${targetFile}`);
            },
          );
        });
      });

      it('removes canonical develop revisions together with the deleted asset', async () => {
        const standardDb = await getKyselyDB();
        const { service, ctx } = createHarness({ db: standardDb, resolveJobs: true });
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const masterPath = await insertDevelopRevision(standardDb, asset.id, user.id, 'legacy.tif');

        await expect(service.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(
          JobStatus.Success,
        );

        expect(collectQueuedFileDeletes(ctx).flat()).toContain(masterPath);
        const remaining = await sql`
          SELECT 1 FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid
        `.execute(standardDb);
        expect(remaining.rows).toEqual([]);
      });
    });
  });

  describe('single-asset updates (update)', () => {
    it('rejects updating an asset owned by another user', async () => {
      const { service, ctx } = createHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      await expect(service.update(factory.auth({ user: outsider }), asset.id, {})).rejects.toThrow(
        'Not found or no asset.update access',
      );
    });

    it('completes a user edit concurrently with metadata extraction without deadlocking (FL-2046)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      const lockHeld = Promise.withResolvers<number>();
      const resumeExtraction = Promise.withResolvers<void>();

      const extractionTx = ctx.database.transaction().execute(async (tx) => {
        const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx);
        await tx.selectFrom('asset').select('id').where('id', '=', asset.id).forUpdate().execute();
        lockHeld.resolve(rows[0].pid);
        await resumeExtraction.promise;

        const txAssets = new AssetRepository(tx);
        await txAssets.update({ id: asset.id, fileModifiedAt: new Date('2024-01-01T00:00:00Z') });
        await txAssets.upsertExif({
          exif: { assetId: asset.id, description: 'From the file' },
          lockedPropertiesBehavior: 'skip',
        });
      });

      const blockerPid = await lockHeld.promise;
      const editPromise = service.update(auth, asset.id, { description: 'Caption', isFavorite: true });
      const bothSettled = Promise.allSettled([extractionTx, editPromise]);

      try {
        const deadline = Date.now() + 10_000;
        for (;;) {
          const { rows } = await sql<{ waiting: number }>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE ${blockerPid}::int = ANY(pg_blocking_pids(pid))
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
        resumeExtraction.resolve();
      }

      const [extractionResult, editResult] = await bothSettled;
      expect(extractionResult).toEqual({ status: 'fulfilled', value: undefined });
      expect(editResult.status).toBe('fulfilled');

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          isFavorite: true,
          fileModifiedAt: new Date('2024-01-01T00:00:00Z'),
          exifInfo: expect.objectContaining({ description: 'Caption' }),
        }),
      );
    });

    it('automatically locks editable EXIF columns on single-asset update', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      const readLocked = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await expect(readLocked()).resolves.toEqual({ lockedProperties: null });

      await service.update(auth, asset.id, {
        latitude: 42,
        longitude: 42,
        rating: 3,
        description: 'foo',
        dateTimeOriginal: '2023-11-19T18:11:00+01:00',
      });

      await expect(readLocked()).resolves.toEqual({
        lockedProperties: ['timeZone', 'rating', 'description', 'latitude', 'longitude', 'dateTimeOriginal'],
      });
    });

    it.each([false, true])(
      'interprets offsetless dateTimeOriginal values as UTC even under a non-UTC SQL session (bulk: %s)',
      async (isBulk) => {
        await primaryDb.connection().execute(async (sessionDb) => {
          const { service, ctx } = createHarness({ db: sessionDb, resolveJobs: true });
          const { user } = await ctx.newUser();
          const auth = factory.auth({ user });
          const { asset } = await ctx.newAsset({ ownerId: user.id });
          await ctx.newExif({ assetId: asset.id, timeZone: 'America/Edmonton' });

          await sql`SET TIME ZONE 'America/Edmonton'`.execute(sessionDb);
          try {
            const payload = { dateTimeOriginal: '2020-06-10T12:30:00.123456' };
            if (isBulk) {
              await service.updateAll(auth, { ids: [asset.id], ...payload });
            } else {
              await service.update(auth, asset.id, payload);
            }

            const exifRow = await sessionDb
              .selectFrom('asset_exif')
              .select([sql<number>`extract(epoch from "dateTimeOriginal")::float8`.as('instant'), 'timeZone'])
              .where('assetId', '=', asset.id)
              .executeTakeFirstOrThrow();
            expect(exifRow).toEqual({ instant: 1_591_792_200.123456, timeZone: 'UTC' });

            await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({
              fileCreatedAt: new Date('2020-06-10T12:30:00.123Z'),
              localDateTime: new Date('2020-06-10T12:30:00.123Z'),
            });
          } finally {
            await sql`RESET TIME ZONE`.execute(sessionDb);
          }
        });
      },
    );

    it.each([false, true])(
      'preserves an IANA time zone name for subsequent relative shifts across DST (bulk: %s)',
      async (isBulk) => {
        const { service, ctx } = createHarness({ resolveJobs: true });
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, timeZone: 'UTC' });

        const payload = { dateTimeOriginal: '2020-03-07T12:30:00-07:00[America/Edmonton]' };
        if (isBulk) {
          await service.updateAll(auth, { ids: [asset.id], ...payload });
        } else {
          await service.update(auth, asset.id, payload);
        }

        const assets = ctx.get(AssetRepository);
        await expect(assets.getById(asset.id, { exifInfo: true })).resolves.toMatchObject({
          exifInfo: { timeZone: 'America/Edmonton' },
        });

        await service.updateAll(auth, { ids: [asset.id], dateTimeRelative: 1440 });

        await expect(assets.getById(asset.id, { exifInfo: true })).resolves.toMatchObject({
          fileCreatedAt: new Date('2020-03-08T19:30:00Z'),
          localDateTime: new Date('2020-03-08T13:30:00Z'),
          exifInfo: { timeZone: 'America/Edmonton' },
        });
      },
    );

    it('updates an offsetless dateTimeOriginal to UTC and locks date/timeZone properties', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'America/Edmonton' });

      await service.update(auth, asset.id, { dateTimeOriginal: '2023-11-19T18:11:00' });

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

    it('updates dateTimeOriginal with an explicit non-UTC offset', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test' });

      await service.update(auth, asset.id, { dateTimeOriginal: '2023-11-19T18:11:00.000-07:00' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-20T01:11:00+00:00', timeZone: 'UTC-7' }),
        }),
      );
    });

    it('updates dateTimeOriginal with explicit Z suffix to UTC', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'UTC-7' });

      await service.update(auth, asset.id, { dateTimeOriginal: '2023-11-19T18:11:00.000Z' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-19T18:11:00+00:00', timeZone: 'UTC' }),
        }),
      );
    });
  });

  describe('approximate dates (FL-936)', () => {
    const fetchDateSnapshot = (ctx: ServiceContext, assetId: string) =>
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
        .where('asset.id', '=', assetId)
        .executeTakeFirstOrThrow();

    // Hand-set decade/year boundaries (including camera-clock reset dates like 1970/1980/2000) are not flagged to check.
    it.each([
      { input: '1975-06-15T23:30:00-07:00', dateAccuracy: 'decade' as const, anchorIso: '1970-01-01T00:00:00.000Z' },
      { input: '1989-12-31T23:59:59+14:00', dateAccuracy: 'decade' as const, anchorIso: '1980-01-01T00:00:00.000Z' },
      { input: '2004-02-29T12:00:00', dateAccuracy: 'decade' as const, anchorIso: '2000-01-01T00:00:00.000Z' },
      { input: '1980-01-01T00:30:00+12:00', dateAccuracy: 'year' as const, anchorIso: '1980-01-01T00:00:00.000Z' },
      { input: '1975-12-31T23:30:00-11:00', dateAccuracy: 'year' as const, anchorIso: '1975-01-01T00:00:00.000Z' },
    ])(
      'normalizes $dateAccuracy precision for $input to $anchorIso without marking it to check',
      async ({ input, dateAccuracy, anchorIso }) => {
        const { service, ctx } = createHarness({ resolveJobs: true });
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, timeZone: 'America/Edmonton' });

        const updated = await service.update(auth, asset.id, { dateTimeOriginal: input, dateAccuracy });

        expect(updated.dateAccuracy).toBe(dateAccuracy);
        expect(new Date(updated.localDateTime).toISOString()).toBe(anchorIso);
        expect(new Date(updated.fileCreatedAt).toISOString()).toBe(anchorIso);

        const snapshot = await fetchDateSnapshot(ctx, asset.id);
        expect(snapshot).toEqual({
          dateAccuracy,
          fileCreatedAt: new Date(anchorIso),
          localDateTime: new Date(anchorIso),
          dateTimeOriginal: new Date(anchorIso),
          timeZone: 'UTC',
          toCheck: false,
          dateSetByHand: true,
        });
        expect(
          dateProblem({ takenAt: snapshot.fileCreatedAt, localDateTime: snapshot.localDateTime, dateSetByHand: true }),
        ).toBe(undefined);
      },
    );

    it('clears approximate accuracy when set to null or superseded by an exact timestamp', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });

      await service.update(auth, asset.id, { dateTimeOriginal: '1975-01-01T00:00:00', dateAccuracy: 'year' });
      const cleared = await service.update(auth, asset.id, { dateAccuracy: null });
      expect(cleared.dateAccuracy).toBeUndefined();
      await expect(fetchDateSnapshot(ctx, asset.id)).resolves.toEqual(
        expect.objectContaining({ dateAccuracy: null, localDateTime: new Date('1975-01-01T00:00:00.000Z') }),
      );

      await service.update(auth, asset.id, { dateTimeOriginal: '1975-01-01T00:00:00', dateAccuracy: 'decade' });
      const exact = await service.update(auth, asset.id, { dateTimeOriginal: '1976-07-04T12:00:00+02:00' });
      expect(exact.dateAccuracy).toBeUndefined();
      await expect(fetchDateSnapshot(ctx, asset.id)).resolves.toEqual(
        expect.objectContaining({
          dateAccuracy: null,
          fileCreatedAt: new Date('1976-07-04T10:00:00.000Z'),
          localDateTime: new Date('1976-07-04T12:00:00.000Z'),
          timeZone: 'UTC+2',
        }),
      );
    });

    it('applies uniform approximate anchors across a bulk batch regardless of supplied timeZone', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const assetIds: string[] = [];

      for (const timeZone of ['Pacific/Auckland', 'America/Edmonton', null]) {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2011-03-04T10:00:00', timeZone });
        assetIds.push(asset.id);
      }

      await service.updateAll(auth, {
        ids: assetIds,
        dateTimeOriginal: '1984-05-05T12:00:00',
        dateAccuracy: 'year',
        timeZone: 'Pacific/Auckland',
      });

      const yearStart = new Date('1984-01-01T00:00:00.000Z');
      for (const assetId of assetIds) {
        await expect(fetchDateSnapshot(ctx, assetId)).resolves.toEqual({
          dateAccuracy: 'year',
          fileCreatedAt: yearStart,
          localDateTime: yearStart,
          dateTimeOriginal: yearStart,
          timeZone: 'UTC',
          toCheck: false,
          dateSetByHand: true,
        });
      }

      await service.updateAll(auth, {
        ids: assetIds,
        dateTimeOriginal: '1984-05-05T12:00:00+12:00',
        timeZone: 'Pacific/Auckland',
      });

      for (const assetId of assetIds) {
        await expect(fetchDateSnapshot(ctx, assetId)).resolves.toEqual(
          expect.objectContaining({
            dateAccuracy: null,
            fileCreatedAt: new Date('1984-05-05T00:00:00.000Z'),
            localDateTime: new Date('1984-05-05T12:00:00.000Z'),
            timeZone: 'Pacific/Auckland',
          }),
        );
      }
    });

    it('leaves approximate-date items untouched by relative shifts or zone-only edits while updating exact items', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });

      const { asset: scannedPhoto } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: scannedPhoto.id, make: 'Epson' });

      const originalTime = new Date('2023-11-19T18:11:00.000Z');
      const { asset: digitalPhoto } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: originalTime,
        localDateTime: originalTime,
      });
      await ctx.newExif({ assetId: digitalPhoto.id, dateTimeOriginal: originalTime, timeZone: 'UTC' });

      await service.updateAll(auth, {
        ids: [scannedPhoto.id],
        dateTimeOriginal: '1975-01-01T00:00:00',
        dateAccuracy: 'decade',
      });
      const initialScanSnapshot = await fetchDateSnapshot(ctx, scannedPhoto.id);

      await service.updateAll(auth, { ids: [scannedPhoto.id, digitalPhoto.id], dateTimeRelative: 60 });
      await service.updateAll(auth, { ids: [scannedPhoto.id, digitalPhoto.id], timeZone: 'Europe/Paris' });

      await expect(fetchDateSnapshot(ctx, scannedPhoto.id)).resolves.toEqual(initialScanSnapshot);
      await expect(fetchDateSnapshot(ctx, digitalPhoto.id)).resolves.toEqual(
        expect.objectContaining({
          dateAccuracy: null,
          fileCreatedAt: new Date('2023-11-19T19:11:00.000Z'),
          localDateTime: new Date('2023-11-19T20:11:00.000Z'),
          timeZone: 'Europe/Paris',
        }),
      );
    });
  });

  describe('bulk updates (updateAll)', () => {
    it('automatically locks editable EXIF columns on bulk update', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      const readLocked = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await expect(readLocked()).resolves.toEqual({ lockedProperties: null });

      await service.updateAll(auth, {
        ids: [asset.id],
        latitude: 42,
        description: 'foo',
        longitude: 42,
        rating: 3,
        dateTimeOriginal: '2023-11-19T18:11:00+01:00',
      });

      await expect(readLocked()).resolves.toEqual({
        lockedProperties: ['timeZone', 'rating', 'description', 'latitude', 'longitude', 'dateTimeOriginal'],
      });
    });

    it('restricts batch location edits and removals to owned items and keeps map markers in sync (FL-51)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const auth = factory.auth({ user });

      await ctx.newPartner({ sharedById: partner.id, sharedWithId: user.id, inTimeline: true });

      const { asset: ownedA } = await ctx.newAsset({ ownerId: user.id });
      const { asset: ownedB } = await ctx.newAsset({ ownerId: user.id });
      const { asset: partnerAsset } = await ctx.newAsset({ ownerId: partner.id });

      for (const { id } of [ownedA, ownedB, partnerAsset]) {
        await ctx.newExif({ assetId: id, latitude: 10, longitude: 20, city: 'Old', country: 'Place' });
      }

      const fetchSortedMarkers = async () =>
        (await ctx.get(MapRepository).getMapMarkers(user.id, [user.id, partner.id], []))
          .map(({ id, lat, lon }) => ({ id, lat, lon }))
          .toSorted((a, b) => a.id.localeCompare(b.id));

      // Any batch containing a read-only partner asset must fail atomically without modifying owned items.
      await expect(
        service.updateAll(auth, { ids: [ownedA.id, partnerAsset.id], latitude: 35.68, longitude: 139.69 }),
      ).rejects.toThrow('Not found or no asset.update access');
      await expect(
        service.updateAll(auth, { ids: [ownedA.id, partnerAsset.id], latitude: null, longitude: null }),
      ).rejects.toThrow('Not found or no asset.update access');

      await expect(fetchSortedMarkers()).resolves.toEqual(
        [ownedA, ownedB, partnerAsset]
          .map(({ id }) => ({ id, lat: 10, lon: 20 }))
          .toSorted((a, b) => a.id.localeCompare(b.id)),
      );

      await service.updateAll(auth, { ids: [ownedA.id, ownedB.id], latitude: 35.68, longitude: 139.69 });
      await service.updateAll(auth, { ids: [ownedB.id], latitude: null, longitude: null });

      await expect(fetchSortedMarkers()).resolves.toEqual(
        [
          { id: ownedA.id, lat: 35.68, lon: 139.69 },
          { id: partnerAsset.id, lat: 10, lon: 20 },
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );
      await expect(ctx.get(MapRepository).getMapStatistics(user.id, [partner.id])).resolves.toEqual({
        archived: 0,
        partner: 1,
        unlocated: 1,
      });
    });

    it('unlocks manually typed place names when coordinates are changed (FL-36, V-24)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, city: 'Paris', country: 'France' });

      await ctx.database
        .updateTable('asset_exif')
        .set({ lockedProperties: ['city', 'country', 'description'] })
        .where('assetId', '=', asset.id)
        .execute();

      await service.updateAll(auth, { ids: [asset.id], latitude: 35.68, longitude: 139.69 });

      const { lockedProperties } = await ctx.database
        .selectFrom('asset_exif')
        .select('lockedProperties')
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect([...(lockedProperties ?? [])].toSorted()).toEqual(['description', 'latitude', 'longitude']);
    });

    it('shifts dateTimeOriginal by a relative minute offset', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      await service.updateAll(factory.auth({ user }), { ids: [asset.id], dateTimeRelative: -11 });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-19T18:00:00+00:00' }),
        }),
      );
    });

    it('preserves existing timeZone and locks properties during a relative shift', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00', timeZone: 'UTC+5' });

      await service.updateAll(factory.auth({ user }), { ids: [asset.id], dateTimeRelative: -1441 });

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

    it('combines a relative shift with a newly assigned timeZone', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      await service.updateAll(factory.auth({ user }), { ids: [asset.id], dateTimeRelative: -11, timeZone: 'UTC+5' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:00:00+00:00',
            timeZone: 'UTC+5',
          }),
        }),
      );
    });

    it('updates asset timeZone to UTC without altering dateTimeOriginal', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00', timeZone: 'UTC-7' });

      await service.updateAll(factory.auth({ user }), { ids: [asset.id], timeZone: 'UTC' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:11:00+00:00',
            timeZone: 'UTC',
          }),
        }),
      );
    });

    it('updates an offsetless dateTimeOriginal in bulk to UTC and locks date/timeZone fields', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'America/Edmonton' });

      await service.updateAll(factory.auth({ user }), { ids: [asset.id], dateTimeOriginal: '2023-11-19T18:11:00' });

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

    it('updates dateTimeOriginal in bulk with a non-UTC offset', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test' });

      await service.updateAll(factory.auth({ user }), {
        ids: [asset.id],
        dateTimeOriginal: '2023-11-19T18:11:00.000-07:00',
      });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-20T01:11:00+00:00', timeZone: 'UTC-7' }),
        }),
      );
    });

    it('updates dateTimeOriginal in bulk with explicit Z suffix to UTC', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'UTC-7' });

      await service.updateAll(factory.auth({ user }), {
        ids: [asset.id],
        dateTimeOriginal: '2023-11-19T18:11:00.000Z',
      });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-19T18:11:00+00:00', timeZone: 'UTC' }),
        }),
      );
    });
  });

  describe('OCR retrieval (getOcr)', () => {
    it('rejects OCR reads for assets the caller cannot access', async () => {
      const { service, ctx } = createHarness();
      const { user: caller } = await ctx.newUser();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      await expect(service.getOcr(factory.auth({ user: caller }), asset.id)).rejects.toThrow(
        'Not found or no asset.read access',
      );
    });

    it('returns unrotated OCR bounding boxes for an accessible asset', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });
      ctx.getMock(OcrRepository).getByAssetId.mockResolvedValue([factory.assetOcr()]);

      await expect(service.getOcr(factory.auth({ user }), asset.id)).resolves.toEqual([
        expect.objectContaining({ x1: 0.1, x2: 0.3, x3: 0.3, x4: 0.1, y1: 0.2, y2: 0.2, y3: 0.4, y4: 0.4 }),
      ]);
    });

    it('transforms OCR coordinates when a rotation edit is present', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });
      await ctx.database
        .insertInto('asset_edit')
        .values({ assetId: asset.id, action: AssetEditAction.Rotate, parameters: { angle: 90 }, sequence: 1 })
        .execute();
      ctx.getMock(OcrRepository).getByAssetId.mockResolvedValue([factory.assetOcr()]);

      await expect(service.getOcr(factory.auth({ user }), asset.id)).resolves.toEqual([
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

  describe('bulk metadata upsert (upsertBulkMetadata)', () => {
    it('inserts a metadata entry for a single asset', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await service.upsertBulkMetadata(factory.auth({ user }), {
        items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'foo' } }],
      });

      const entries = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(entries.length).toEqual(1);
      expect(entries[0]).toEqual(
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'foo' } }),
      );
    });

    it('overwrites an existing metadata key on conflict', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'old-id' } });

      const assets = ctx.get(AssetRepository);
      await expect(assets.getMetadata(asset.id)).resolves.toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'old-id' } }),
      ]);

      await service.upsertBulkMetadata(factory.auth({ user }), {
        items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'new-id' } }],
      });

      await expect(assets.getMetadata(asset.id)).resolves.toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'new-id' } }),
      ]);
    });

    it('upserts metadata entries across multiple assets in one call', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset: first } = await ctx.newAsset({ ownerId: user.id });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });

      await service.upsertBulkMetadata(factory.auth({ user }), {
        items: [
          { assetId: first.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
          { assetId: second.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id2' } },
        ],
      });

      const assets = ctx.get(AssetRepository);
      await expect(assets.getMetadata(first.id)).resolves.toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } }),
      ]);
      await expect(assets.getMetadata(second.id)).resolves.toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id2' } }),
      ]);
    });

    it('stores multiple distinct metadata keys for the same asset', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await service.upsertBulkMetadata(factory.auth({ user }), {
        items: [
          { assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
          { assetId: asset.id, key: 'some-other-key', value: { foo: 'bar' } },
        ],
      });

      const entries = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } }),
          expect.objectContaining({ key: 'some-other-key', value: { foo: 'bar' } }),
        ]),
      );
    });
  });

  describe('bulk metadata deletion (deleteBulkMetadata)', () => {
    it('deletes an existing metadata key from an asset', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'foo' } });

      await service.deleteBulkMetadata(factory.auth({ user }), {
        items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp }],
      });

      const entries = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(entries.length).toEqual(0);
    });

    it('succeeds cleanly when the targeted metadata key does not exist', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await service.deleteBulkMetadata(factory.auth({ user }), {
        items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp }],
      });

      const entries = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(entries.length).toEqual(0);
    });

    it('deletes metadata keys across multiple assets in one batch', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset: first } = await ctx.newAsset({ ownerId: user.id });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({ assetId: first.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } });
      await ctx.newMetadata({ assetId: second.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id2' } });

      await service.deleteBulkMetadata(factory.auth({ user }), {
        items: [
          { assetId: first.id, key: AssetMetadataKey.MobileApp },
          { assetId: second.id, key: AssetMetadataKey.MobileApp },
        ],
      });

      const assets = ctx.get(AssetRepository);
      await expect(assets.getMetadata(first.id)).resolves.toEqual([]);
      await expect(assets.getMetadata(second.id)).resolves.toEqual([]);
    });

    it('deletes multiple metadata keys belonging to the same asset', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } });
      await ctx.newMetadata({ assetId: asset.id, key: 'some-other-key', value: { foo: 'bar' } });

      await service.deleteBulkMetadata(factory.auth({ user }), {
        items: [
          { assetId: asset.id, key: AssetMetadataKey.MobileApp },
          { assetId: asset.id, key: 'some-other-key' },
        ],
      });

      await expect(ctx.get(AssetRepository).getMetadata(asset.id)).resolves.toEqual([]);
    });

    it('leaves unspecified metadata keys intact on the asset', async () => {
      const { service, ctx } = createHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } });
      await ctx.newMetadata({ assetId: asset.id, key: 'some-other-key', value: { foo: 'bar' } });

      await service.deleteBulkMetadata(factory.auth({ user }), {
        items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp }],
      });

      await expect(ctx.get(AssetRepository).getMetadata(asset.id)).resolves.toEqual([
        expect.objectContaining({ key: 'some-other-key', value: { foo: 'bar' } }),
      ]);
    });
  });

  describe('non-destructive edits (editAsset)', () => {
    it('rejects editing an asset owned by another user', async () => {
      const { service, ctx } = createHarness();
      const { user: caller } = await ctx.newUser();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });

      await expect(
        service.editAsset(factory.auth({ user: caller }), asset.id, {
          edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
        }),
      ).rejects.toThrow('Not found or no asset.edit.create access');
    });

    it('persists edit actions and marks the asset as edited', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });

      const rotationEdit = { action: AssetEditAction.Rotate, parameters: { angle: 90 } } as const;
      const expectedEdit = { ...rotationEdit, id: expect.any(String) };

      await expect(service.editAsset(factory.auth({ user }), asset.id, { edits: [rotationEdit] })).resolves.toEqual({
        assetId: asset.id,
        edits: [expectedEdit],
      });
      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toEqual(
        expect.objectContaining({ isEdited: true }),
      );
      await expect(ctx.get(AssetEditRepository).getAll(asset.id)).resolves.toEqual([expectedEdit]);
    });
  });

  describe('album cover and person face updates on Locked move (FL-53)', () => {
    const earlierDate = new Date('2024-01-01T00:00:00.000Z');
    const laterDate = new Date('2024-06-01T00:00:00.000Z');

    const createCoverScenario = async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user: owner } = await ctx.newUser();
      const { user: otherOwner } = await ctx.newUser();
      const auth = createElevatedAuth(owner);

      const { asset: coverAsset } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: laterDate });
      const { asset: alternateAsset } = await ctx.newAsset({ ownerId: owner.id, fileCreatedAt: earlierDate });

      const { album: ownerAlbum } = await ctx.newAlbum({ ownerId: owner.id, albumThumbnailAssetId: coverAsset.id }, [
        coverAsset.id,
        alternateAsset.id,
      ]);
      const { album: otherUserAlbum } = await ctx.newAlbum(
        { ownerId: otherOwner.id, albumThumbnailAssetId: coverAsset.id },
        [coverAsset.id],
      );

      const readCoverAssetId = (albumId: string) =>
        ctx.database
          .selectFrom('album')
          .select('albumThumbnailAssetId')
          .where('id', '=', albumId)
          .executeTakeFirstOrThrow()
          .then((row) => row.albumThumbnailAssetId);

      return { service, ctx, auth, coverAsset, alternateAsset, ownerAlbum, otherUserAlbum, readCoverAssetId };
    };

    it("retains the owner's album cover and clears another user's album cover on single lock (FL-2210)", async () => {
      const { service, auth, coverAsset, ownerAlbum, otherUserAlbum, readCoverAssetId } = await createCoverScenario();

      await service.update(auth, coverAsset.id, { visibility: AssetVisibility.Locked });

      await expect(readCoverAssetId(ownerAlbum.id)).resolves.toBe(coverAsset.id);
      await expect(readCoverAssetId(otherUserAlbum.id)).resolves.toBeNull();
    });

    it("retains the owner's album cover and clears another user's album cover on bulk lock (FL-2210)", async () => {
      const { service, auth, coverAsset, ownerAlbum, otherUserAlbum, readCoverAssetId } = await createCoverScenario();

      await service.updateAll(auth, { ids: [coverAsset.id], visibility: AssetVisibility.Locked });

      await expect(readCoverAssetId(ownerAlbum.id)).resolves.toBe(coverAsset.id);
      await expect(readCoverAssetId(otherUserAlbum.id)).resolves.toBeNull();
    });

    it('keeps the album cover unchanged when an asset is archived rather than locked', async () => {
      const { service, auth, coverAsset, ownerAlbum, readCoverAssetId } = await createCoverScenario();

      await service.updateAll(auth, { ids: [coverAsset.id], visibility: AssetVisibility.Archive });

      await expect(readCoverAssetId(ownerAlbum.id)).resolves.toBe(coverAsset.id);
    });

    it("reassigns a person's featured face to the next face and queues thumbnail regeneration on lock", async () => {
      const { service, ctx, auth, coverAsset, alternateAsset } = await createCoverScenario();
      const { person } = await ctx.newPerson({ ownerId: auth.user.id, thumbnailPath: '/thumbs/person.jpeg' });

      const { assetFace: lockedFace } = await ctx.newAssetFace({
        assetId: coverAsset.id,
        personGroupId: person.personGroupId,
      });
      const { assetFace: replacementFace } = await ctx.newAssetFace({
        assetId: alternateAsset.id,
        personGroupId: person.personGroupId,
      });

      await ctx.database
        .updateTable('person')
        .set({ faceAssetId: lockedFace.id })
        .where('ownerId', '=', auth.user.id)
        .where('personGroupId', '=', person.personGroupId)
        .execute();

      await service.updateAll(auth, { ids: [coverAsset.id], visibility: AssetVisibility.Locked });

      await expect(
        ctx.database
          .selectFrom('person')
          .select(['faceAssetId', 'thumbnailPath'])
          .where('ownerId', '=', auth.user.id)
          .where('personGroupId', '=', person.personGroupId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ faceAssetId: replacementFace.id, thumbnailPath: '' });

      expect(ctx.getMock(JobRepository).queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: auth.user.id, personGroupId: person.personGroupId },
        },
      ]);
    });
  });

  describe('real-time notifications for stack siblings on Locked state change (FL-53)', () => {
    it('broadcasts lock updates and hide events for both primary and sibling on single lock (FL-1767)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = createElevatedAuth(user);
      const { asset: primary } = await ctx.newAsset({ ownerId: user.id });
      const { asset: sibling } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newStack({ ownerId: user.id }, [primary.id, sibling.id]);

      await service.update(auth, primary.id, { visibility: AssetVisibility.Locked });

      const wsMock = ctx.getMock(WebsocketRepository);
      for (const id of [primary.id, sibling.id]) {
        expect(wsMock.clientSend).toHaveBeenCalledWith(
          'on_asset_update',
          expect.any(Array),
          expect.objectContaining({ id, visibility: AssetVisibility.Locked }),
        );
        expect(wsMock.clientSendExcept).toHaveBeenCalledWith('on_asset_hidden', user.id, expect.any(Array), id);
      }
    });

    it('broadcasts lock updates and hide events for stack siblings during a bulk lock (FL-1767)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = createElevatedAuth(user);
      const { asset: primary } = await ctx.newAsset({ ownerId: user.id });
      const { asset: sibling } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newStack({ ownerId: user.id }, [primary.id, sibling.id]);

      await service.updateAll(auth, { ids: [primary.id], visibility: AssetVisibility.Locked });

      const wsMock = ctx.getMock(WebsocketRepository);
      expect(wsMock.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array),
        expect.objectContaining({ id: sibling.id, visibility: AssetVisibility.Locked }),
      );
      expect(wsMock.clientSendExcept).toHaveBeenCalledWith('on_asset_hidden', user.id, expect.any(Array), sibling.id);
    });

    it('broadcasts a single lock update when locking an unstacked asset (FL-1767)', async () => {
      const { service, ctx } = createHarness({ resolveJobs: true });
      const { user } = await ctx.newUser();
      const auth = createElevatedAuth(user);
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await service.update(auth, asset.id, { visibility: AssetVisibility.Locked });

      const wsMock = ctx.getMock(WebsocketRepository);
      expect(wsMock.clientSend).toHaveBeenCalledTimes(1);
      expect(wsMock.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array),
        expect.objectContaining({ id: asset.id }),
      );
      expect(wsMock.clientSendExcept).toHaveBeenCalledWith('on_asset_hidden', user.id, expect.any(Array), asset.id);
    });
  });
});
