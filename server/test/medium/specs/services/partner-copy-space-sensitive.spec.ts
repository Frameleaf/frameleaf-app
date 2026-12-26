import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumKind, AlbumUserRole, AssetLockReason, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetOriginField, PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { PartnerCopyService } from 'src/services/partner-copy.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * An item is sensitive without a lock record while "hide flagged photos until unlocked" is off. Its owner sees it
 * unlocked, but a member syncing a space gets it Locked, or not at all.
 */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

/** A space `friend` syncs and `owner` shares Locked items with, and a way to add items to it. */
const setup = async () => {
  const { sut, ctx } = newMediumService(PartnerCopyService, {
    database: db,
    real: [
      AlbumRepository,
      AssetRepository,
      ConfigRepository,
      PartnerOriginRepository,
      PartnerRepository,
      PersonRepository,
      PhysicalFileRepository,
      SearchRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  ctx.getMock(EventRepository).emit.mockResolvedValue();

  const origins = ctx.get(PartnerOriginRepository);
  const assets = ctx.get(AssetRepository);
  const { user: owner } = await ctx.newUser();
  const { user: friend } = await ctx.newUser();
  const { id: spaceId } = await ctx
    .get(AlbumRepository)
    .create(
      { albumName: 'space', kind: AlbumKind.Space },
      [],
      [{ userId: owner.id, role: AlbumUserRole.Owner }],
      owner.id,
    );
  await ctx.newAlbumUser({ albumId: spaceId, userId: friend.id, role: AlbumUserRole.Viewer });
  await origins.startSpaceSync(spaceId, friend.id, false, 0);
  await origins.setSpaceLockedSync(spaceId, owner.id, true);

  const setSensitive = (id: string, is_nsfw: boolean) =>
    db.updateTable('asset').set({ is_nsfw }).where('id', '=', id).execute();
  const newSensitiveItem = async (extra: { livePhotoVideoId?: string } = {}) => {
    const { asset } = await ctx.newAsset({
      ownerId: owner.id,
      originalPath: `/data/upload/${owner.id}/${randomUUID()}.jpg`,
      ...extra,
    });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1234 });
    await setSensitive(asset.id, true);
    await ctx.newAlbumAsset({ albumId: spaceId, assetId: asset.id });
    return asset;
  };
  const lockReasons = async (id: string) => (await assets.getLockReasons([id])).map(({ reason }) => reason);
  const propagate = (sourceId: string, ...fields: AssetOriginField[]) =>
    sut.handlePropagate({ kind: 'asset', sourceId, fields });
  return { sut, ctx, assets, owner, friend, spaceId, setSensitive, newSensitiveItem, lockReasons, propagate };
};

describe('shared space copies of a sensitive item without a lock record (FL-2443)', () => {
  it('stay Locked after copying, copying again and a propagated edit', async () => {
    const { sut, friend, spaceId, newSensitiveItem, lockReasons, propagate } = await setup();
    const source = await newSensitiveItem();

    const copyId = await sut.copySpaceAsset(spaceId, source.id, friend.id);
    await expect(lockReasons(source.id)).resolves.toEqual([]);
    await expect(lockReasons(copyId!)).resolves.toEqual([AssetLockReason.Detected]);

    await expect(sut.copySpaceAsset(spaceId, source.id, friend.id)).resolves.toBe(copyId);
    await expect(lockReasons(copyId!)).resolves.toEqual([AssetLockReason.Detected]);

    await propagate(source.id, AssetOriginField.Tags, AssetOriginField.Visibility);
    await expect(lockReasons(copyId!)).resolves.toEqual([AssetLockReason.Detected]);
  });

  it('unlock only once the source is neither sensitive, Locked nor hidden by a rule', async () => {
    const { sut, ctx, assets, owner, friend, spaceId, setSensitive, newSensitiveItem, lockReasons, propagate } =
      await setup();
    const source = await newSensitiveItem();
    const copyId = (await sut.copySpaceAsset(spaceId, source.id, friend.id))!;
    const { tag } = await ctx.newTag({ userId: owner.id, value: 'private' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [source.id] });
    await ctx.get(UserRepository).upsertMetadata(owner.id, {
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { tagIds: [tag.id], scope: 'visible' } } },
    });
    await assets.lock([source.id], AssetLockReason.Marked, owner.id);

    await setSensitive(source.id, false);
    await propagate(source.id, AssetOriginField.Sensitive);
    await expect(lockReasons(copyId)).resolves.toHaveLength(1);

    await assets.unlock([source.id]);
    await propagate(source.id, AssetOriginField.Visibility);
    await expect(lockReasons(copyId)).resolves.toHaveLength(1);

    await db.deleteFrom('tag_asset').where('assetId', '=', source.id).execute();
    await propagate(source.id, AssetOriginField.Tags);
    await expect(lockReasons(copyId)).resolves.toEqual([]);
  });

  it('lock when the source turns sensitive after it was copied', async () => {
    const { sut, friend, spaceId, setSensitive, newSensitiveItem, lockReasons, propagate } = await setup();
    const source = await newSensitiveItem();
    await setSensitive(source.id, false);
    const copyId = (await sut.copySpaceAsset(spaceId, source.id, friend.id))!;
    await expect(lockReasons(copyId)).resolves.toEqual([]);

    await setSensitive(source.id, true);
    await propagate(source.id, AssetOriginField.Sensitive);
    await expect(lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
  });

  it("leaves a partner's copy as unlocked as the source, both parts of a Live Photo alike", async () => {
    const { sut, ctx, owner, friend, newSensitiveItem, lockReasons, propagate } = await setup();
    await ctx.newPartner({ sharedById: owner.id, sharedWithId: friend.id });
    const { asset: motion } = await ctx.newAsset({
      ownerId: owner.id,
      visibility: AssetVisibility.Hidden,
      originalPath: `/data/upload/${owner.id}/${randomUUID()}.mov`,
    });
    await ctx.newExif({ assetId: motion.id, fileSizeInByte: 1234 });
    const source = await newSensitiveItem({ livePhotoVideoId: motion.id });

    const copyId = (await sut.copyAsset(source.id, friend.id, owner.id))!;
    const copy = await ctx.get(AssetRepository).getById(copyId);
    expect(copy).toMatchObject({ is_nsfw: true, livePhotoVideoId: expect.any(String) });
    await propagate(source.id, AssetOriginField.Tags);
    await expect(lockReasons(copyId)).resolves.toEqual([]);
    await expect(lockReasons(copy!.livePhotoVideoId!)).resolves.toEqual([]);
  });
});
