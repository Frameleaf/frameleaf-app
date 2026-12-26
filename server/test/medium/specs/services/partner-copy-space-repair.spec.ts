import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AlbumKind, AlbumUserRole, AssetLockReason, JobName, UserMetadataKey } from 'src/enum.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { PartnerCopyService, recordAlbumContents } from 'src/services/partner-copy.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2442: copies for members syncing a shared space that were never queued are found and queued again. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

/** `owner`'s album linked into a space that `friend` syncs, with the first sync finished. */
const setup = async () => {
  const { sut, ctx } = newMediumService(PartnerCopyService, {
    database: db,
    real: [
      AlbumRepository,
      AlbumUserRepository,
      AssetRepository,
      ClassificationRepository,
      ConfigRepository,
      PartnerOriginRepository,
      PartnerRepository,
      PersonRepository,
      PhysicalFileRepository,
      SearchRepository,
      SmartAlbumRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });
  const job = ctx.getMock(JobRepository);
  job.queue.mockResolvedValue();
  job.queueAll.mockResolvedValue();
  ctx.getMock(EventRepository).emit.mockResolvedValue();

  const origins = ctx.get(PartnerOriginRepository);
  const { user: owner } = await ctx.newUser();
  const { user: friend } = await ctx.newUser();
  const smart = ctx.get(SmartAlbumRepository);
  await smart.ensureForUser(owner.id, [{ kind: 'travel', name: 'Travel' }]);
  const smartAlbumId = (await smart.getSmartAlbumIdForOwnerAndKind(owner.id, 'travel'))!;
  const { albumId } = await db
    .selectFrom('smart_album')
    .select('albumId')
    .where('id', '=', smartAlbumId)
    .executeTakeFirstOrThrow();
  const { id: spaceId } = await ctx
    .get(AlbumRepository)
    .create(
      { albumName: 'space', kind: AlbumKind.Space },
      [],
      [{ userId: owner.id, role: AlbumUserRole.Owner }],
      owner.id,
    );
  await ctx.newAlbumUser({ albumId: spaceId, userId: friend.id, role: AlbumUserRole.Viewer });
  await ctx
    .get(AlbumUserRepository)
    .createLinkedAlbum({ albumId: spaceId, linkedAlbumId: albumId, userId: owner.id, includeSubAlbums: false });

  const newItem = async (ownerId = owner.id) => {
    const { asset } = await ctx.newAsset({ ownerId, originalPath: `/data/upload/${ownerId}/${randomUUID()}.jpg` });
    await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1234 });
    return asset;
  };
  // the album holds an item when the sync starts, so the friend has a copy of the album too
  const first = await newItem();
  await ctx.newAlbumAsset({ albumId, assetId: first.id });
  await origins.startSpaceSync(spaceId, friend.id, true, 1);
  await sut.handleSpaceSyncBackfill({ spaceId, userId: friend.id });
  const albumCopyId = (await origins.getCopyId('album', albumId, friend.id))!;
  job.queueAll.mockClear();

  /** Run the queued copies for the friend and album updates; how many copies there were. */
  const run = async () => {
    const queued = job.queueAll.mock.calls.flatMap(([items]) => items);
    // the repair looks at every space, the ones earlier tests left here included
    const items = queued.filter(
      (item) =>
        (item.name !== JobName.SharedSpaceCopyAsset && item.name !== JobName.SharedSpaceCopyAlbum) ||
        item.data.targetOwnerId === friend.id,
    );
    job.queueAll.mockClear();
    for (const item of items) {
      switch (item.name) {
        case JobName.SharedSpaceCopyAsset: {
          await sut.handleSpaceCopyAsset(item.data);
          break;
        }
        case JobName.SharedSpaceCopyAlbum: {
          await sut.handleSpaceCopyAlbum(item.data);
          break;
        }
        case JobName.PartnerPropagate: {
          await sut.handlePropagate(item.data);
          break;
        }
        default: {
          break;
        }
      }
    }
    job.queueAll.mockClear();
    return items.filter(({ name }) => name === JobName.SharedSpaceCopyAsset).length;
  };
  const copies = async (sourceId: string) =>
    (
      await db
        .selectFrom('asset')
        .innerJoin('asset as source', 'source.checksum', 'asset.checksum')
        .select('asset.id')
        .where('source.id', '=', sourceId)
        .where('asset.ownerId', '=', friend.id)
        .execute()
    ).map(({ id }) => id);

  return { sut, ctx, job, origins, owner, friend, spaceId, albumId, smartAlbumId, albumCopyId, newItem, run, copies };
};
type Fixture = Awaited<ReturnType<typeof setup>>;

/** Each way an item gets into an album without the album page: what it saves before any copy is queued. */
const writers: Record<string, (fixture: Fixture, assetId: string) => Promise<unknown>> = {
  'an album addition': ({ ctx, albumId }, assetId) => ctx.get(AlbumRepository).addAssetIds(albumId, [assetId]),
  'a merge of duplicates': ({ ctx, albumId }, assetId) =>
    ctx.get(AlbumRepository).addAssetIdsToAlbums([{ albumId, assetId }]),
  'a smart album': ({ ctx, smartAlbumId }, assetId) =>
    ctx.get(SmartAlbumRepository).addAssetToSmartAlbum(smartAlbumId, assetId, 'tag'),
  'a sorting rule or tidy-up': async ({ ctx, owner, albumId }, assetId) => {
    const rules = ctx.get(ClassificationRepository);
    const rule = await rules.createRule({ ownerId: owner.id, albumId, action: 'apply' } as never);
    await rules.apply(rule, [assetId], new Map([[assetId, 1]]));
  },
};

describe('shared space copies that were never queued (FL-2442)', () => {
  it.each(Object.keys(writers))('recovers one from %s, once', async (name) => {
    const fixture = await setup();
    const { sut, job, origins, albumId, albumCopyId, newItem, run, copies } = fixture;
    const item = await newItem();
    await writers[name](fixture, item.id);
    job.queueAll.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(
      recordAlbumContents({ partnerOrigin: origins, job: job as never }, albumId, [item.id]),
    ).rejects.toThrow('queue unavailable');
    job.queueAll.mockClear();
    await expect(copies(item.id)).resolves.toEqual([]);

    await sut.onNightlyRepairSpaceCopies();
    await expect(run()).resolves.toBe(1);
    const [copyId, ...others] = await copies(item.id);
    expect(others).toEqual([]);
    await expect(origins.getAlbumAssetIds(albumCopyId)).resolves.toContain(copyId);

    // nothing is owed any more
    await sut.onNightlyRepairSpaceCopies();
    await expect(run()).resolves.toBe(0);
    await expect(copies(item.id)).resolves.toEqual([copyId]);
  });

  it('recovers one lost when the server stopped, at the next start', async () => {
    const { sut, ctx, albumId, newItem, run, copies } = await setup();
    const item = await newItem();
    await ctx.newAlbumAsset({ albumId, assetId: item.id });

    await sut.onBootstrapRepairSpaceCopies();
    await expect(run()).resolves.toBe(1);
    await expect(copies(item.id)).resolves.toHaveLength(1);
  });

  it('makes one copy when the lost one was queued after all', async () => {
    const { sut, ctx, job, origins, albumId, newItem, run, copies } = await setup();
    const item = await newItem();
    await ctx.newAlbumAsset({ albumId, assetId: item.id });

    await recordAlbumContents({ partnerOrigin: origins, job: job as never }, albumId, [item.id]);
    await sut.onNightlyRepairSpaceCopies();
    expect(job.queueAll).toHaveBeenCalled();
    await expect(run()).resolves.toBe(2);
    await expect(copies(item.id)).resolves.toHaveLength(1);
  });

  it('puts an item the member already had in their copy of the album', async () => {
    const { sut, ctx, origins, friend, albumId, albumCopyId, newItem, run } = await setup();
    const item = await newItem();
    const { asset: own } = await ctx.newAsset({ ownerId: friend.id, checksum: item.checksum });
    await ctx.newAlbumAsset({ albumId, assetId: item.id });

    await sut.onNightlyRepairSpaceCopies();
    await expect(run()).resolves.toBe(0);
    await expect(origins.getAlbumAssetIds(albumCopyId)).resolves.toContain(own.id);
  });

  it('does not bring back a copy the member deleted', async () => {
    const { sut, ctx, albumId, newItem, run, copies } = await setup();
    const item = await newItem();
    await ctx.newAlbumAsset({ albumId, assetId: item.id });
    await sut.onNightlyRepairSpaceCopies();
    await run();
    const [copyId] = await copies(item.id);
    await db.deleteFrom('asset').where('id', '=', copyId).execute();

    await sut.onNightlyRepairSpaceCopies();
    await expect(run()).resolves.toBe(0);
    await expect(copies(item.id)).resolves.toEqual([]);
  });

  it('leaves out Locked, sensitive and rule-hidden items until their owner shares them, then copies them Locked', async () => {
    const { sut, ctx, origins, owner, spaceId, albumId, newItem, run, copies } = await setup();
    const assets = ctx.get(AssetRepository);
    const [locked, sensitive, hidden] = [await newItem(), await newItem(), await newItem()];
    for (const { id } of [locked, sensitive, hidden]) {
      await ctx.newAlbumAsset({ albumId, assetId: id });
    }
    await assets.lock([locked.id], AssetLockReason.Marked, null);
    await db.updateTable('asset').set({ is_nsfw: true }).where('id', '=', sensitive.id).execute();
    const { tag } = await ctx.newTag({ userId: owner.id, value: 'private' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [hidden.id] });
    await ctx.get(UserRepository).upsertMetadata(owner.id, {
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { tagIds: [tag.id], scope: 'visible' } } },
    });

    await sut.onNightlyRepairSpaceCopies();
    await expect(run()).resolves.toBe(0);

    await origins.setSpaceLockedSync(spaceId, owner.id, true);
    await sut.onNightlyRepairSpaceCopies();
    await expect(run()).resolves.toBe(3);
    await expect(copies(sensitive.id)).resolves.toHaveLength(1);
    for (const { id } of [locked, hidden]) {
      await expect(assets.getLockReasons(await copies(id))).resolves.toHaveLength(1);
    }
  });

  it('makes an album copy that was never made, but not one the member deleted', async () => {
    const { sut, ctx, origins, owner, friend, spaceId, newItem, run } = await setup();
    const { album } = await ctx.newAlbum({ ownerId: owner.id }, [(await newItem()).id]);
    await ctx
      .get(AlbumUserRepository)
      .createLinkedAlbum({ albumId: spaceId, linkedAlbumId: album.id, userId: owner.id, includeSubAlbums: false });

    await sut.onNightlyRepairSpaceCopies();
    await run();
    const copyId = (await origins.getCopyId('album', album.id, friend.id))!;
    await expect(origins.getAlbumAssetIds(copyId)).resolves.toHaveLength(1);

    await ctx.get(AlbumRepository).delete(copyId);
    await sut.onNightlyRepairSpaceCopies();
    await run();
    await expect(origins.getCopyId('album', album.id, friend.id)).resolves.toBeUndefined();
  });

  it('repairs the other syncs and the album copies when one sync fails', async () => {
    // syncs are repaired in the order of their spaces
    const [failing, other] = [await setup(), await setup()].toSorted((a, b) => a.spaceId.localeCompare(b.spaceId));
    const owed = await failing.newItem();
    await failing.ctx.newAlbumAsset({ albumId: failing.albumId, assetId: owed.id });
    const item = await other.newItem();
    await other.ctx.newAlbumAsset({ albumId: other.albumId, assetId: item.id });
    const held = await other.newItem();
    const { asset: own } = await other.ctx.newAsset({ ownerId: other.friend.id, checksum: held.checksum });
    await other.ctx.newAlbumAsset({ albumId: other.albumId, assetId: held.id });
    let failures = 0;
    other.job.queueAll.mockImplementation((items) => {
      if (items.some(({ data }) => (data as { targetOwnerId?: string })?.targetOwnerId === failing.friend.id)) {
        failures++;
        return Promise.reject(new Error('queue unavailable'));
      }
      return Promise.resolve();
    });

    await other.sut.onNightlyRepairSpaceCopies();
    expect(failures).toBe(1);
    await expect(other.run()).resolves.toBe(1);
    const [copyId] = await other.copies(item.id);
    const inCopy = await other.origins.getAlbumAssetIds(other.albumCopyId);
    expect(inCopy).toEqual(expect.arrayContaining([copyId, own.id]));
  });

  it('never fails the start or the nightly run', async () => {
    const { sut, ctx, job, albumId, newItem } = await setup();
    await ctx.newAlbumAsset({ albumId, assetId: (await newItem()).id });
    job.queueAll.mockRejectedValue(new Error('queue unavailable'));
    await expect(sut.onNightlyRepairSpaceCopies()).resolves.toBeUndefined();
  });
});
