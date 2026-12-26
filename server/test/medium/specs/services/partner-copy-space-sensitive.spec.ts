import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { defaults } from 'src/config.js';
import { AssetImageEnrichmentAction } from 'src/dtos/asset.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  AssetVisibility,
  JobName,
  JobStatus,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { AssetOriginField, PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import { BaseService } from 'src/services/base.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { PartnerCopyService } from 'src/services/partner-copy.service.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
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
      AccessRepository,
      AlbumRepository,
      AssetJobRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      PartnerOriginRepository,
      PartnerRepository,
      PersonRepository,
      PhysicalFileRepository,
      SearchRepository,
      SessionRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [
      EventRepository,
      JobRepository,
      LoggingRepository,
      MachineLearningRepository,
      MlDestinationRepository,
      WebsocketRepository,
    ],
  });
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  ctx.getMock(JobRepository).queueInTransaction.mockResolvedValue();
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

describe('a sensitive verdict that changes after the item was copied (FL-2444)', () => {
  /** Detection, the metadata API and reviews as they run on a server that does not hide flagged photos. */
  const setupLive = async () => {
    const base = await setup();
    const { sut, ctx, owner } = base;
    const config = structuredClone(defaults);
    config.machineLearning.enabled = true;
    config.machineLearning.nsfwDetection.enabled = true;
    config.machineLearning.nsfwDetection.hideFromLibrary = false;
    const enrichment = BaseService.create(ImageEnrichmentService, sut);
    const assetService = BaseService.create(AssetService, sut);
    for (const service of [enrichment, assetService]) {
      vi.spyOn(service, 'getConfig').mockResolvedValue(config);
    }
    useRealJobPublication(db, ctx.getMock(JobRepository), [enrichment]);
    ctx
      .getMock(EventRepository)
      .emit.mockImplementation(async (...[event, args]: unknown[]) =>
        event === 'AssetLocked' ? sut.onAssetLocked(args as { assetIds: string[] }) : undefined,
      );
    /** Runs the propagation that was queued, and what that queues in turn. */
    const runQueued = async () => {
      const { queueAll, queueInTransaction } = ctx.getMock(JobRepository);
      while (queueAll.mock.calls.length + queueInTransaction.mock.calls.length > 0) {
        const items = [
          ...queueInTransaction.mock.calls.splice(0).map(([, item]) => item),
          ...queueAll.mock.calls.splice(0).flatMap(([items]) => items),
        ];
        for (const item of items) {
          if (item.name === JobName.PartnerPropagate) {
            await sut.handlePropagate(item.data);
          }
        }
      }
    };
    const detect = async (id: string, isNsfw: boolean | Error) => {
      const detector = ctx.getMock(MachineLearningRepository).detectNsfw;
      if (isNsfw instanceof Error) {
        detector.mockRejectedValueOnce(isNsfw);
      } else {
        detector.mockResolvedValueOnce({ isNsfw, score: 0.99, labels: {} });
      }
      await expect(enrichment.handleNsfwDetection({ id })).resolves.toBe(
        isNsfw instanceof Error ? JobStatus.Failed : JobStatus.Success,
      );
      await runQueued();
    };
    const newItem = async () => {
      const item = await base.newSensitiveItem();
      await base.setSensitive(item.id, false);
      await ctx.newAssetFile({ assetId: item.id, type: AssetFileType.Preview, path: `/data/thumbs/${item.id}.webp` });
      return item;
    };
    const authOf = (userId: string) => factory.auth({ user: { id: userId }, session: { hasElevatedPermission: true } });
    const flag = async (id: string) => (await base.assets.getById(id))?.is_nsfw;
    const verdict = async (id: string) =>
      (
        (await base.assets.getMetadataByKey(id, AssetMetadataKey.MlEnrichment))?.value as
          { nsfwDetection?: { review?: { isNsfw: boolean }; result?: { isNsfw: boolean } } } | undefined
      )?.nsfwDetection;
    const overridden = async (id: string) =>
      (await ctx.get(PartnerOriginRepository).getOrigin('asset', id))?.overriddenFields;
    return {
      ...base,
      enrichment,
      assetService,
      runQueued,
      detect,
      newItem,
      ownerAuth: authOf(owner.id),
      friendAuth: authOf(base.friend.id),
      flag,
      verdict,
      overridden,
    };
  };

  it('locks the copy when detection flags the source, and unlocks it when the source is marked safe', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);

    await t.detect(source.id, true);
    await expect(t.lockReasons(source.id)).resolves.toEqual([]);
    await expect(t.lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
    await expect(t.flag(copyId)).resolves.toBe(true);
    // the model's verdict is nobody's edit: the copy still follows
    await expect(t.overridden(copyId)).resolves.toEqual([]);

    await t.enrichment.updateAssetEnrichment(t.ownerAuth, source.id, { action: AssetImageEnrichmentAction.MarkSafe });
    await t.runQueued();
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);
    await expect(t.flag(copyId)).resolves.toBe(false);
    await expect(t.verdict(copyId)).resolves.toMatchObject({ review: { isNsfw: false } });
  });

  it('follows a later detection that finds nothing, but never a failed one', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    await t.detect(source.id, true);
    await t.detect(source.id, new Error('model unavailable'));
    await expect(t.lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
    await t.detect(source.id, false);
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);
    await expect(t.flag(copyId)).resolves.toBe(false);
  });

  it('follows a verdict written, reviewed and removed through the metadata API', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    const detected = { status: 'success', result: { isNsfw: true, score: 0.99, labels: {} } };
    const write = async (nsfwDetection: object) => {
      const items = [{ key: AssetMetadataKey.MlEnrichment, value: { nsfwDetection } }];
      await t.assetService.upsertMetadata(t.ownerAuth, source.id, { items });
      await t.runQueued();
    };

    await write(detected);
    await expect(t.lockReasons(source.id)).resolves.toEqual([]);
    await expect(t.lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
    await write({ ...detected, review: { isNsfw: false } });
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);

    await write(detected);
    await expect(t.lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
    await t.assetService.deleteMetadataByKey(t.ownerAuth, source.id, AssetMetadataKey.MlEnrichment);
    await t.runQueued();
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);
    await expect(t.flag(copyId)).resolves.toBe(false);
    await expect(t.verdict(copyId)).resolves.toBeUndefined();
  });

  it('reaches a copy of the copy in another space', async () => {
    const t = await setupLive();
    const { user: third } = await t.ctx.newUser();
    const { id: nextSpaceId } = await t.ctx
      .get(AlbumRepository)
      .create(
        { albumName: 'next', kind: AlbumKind.Space },
        [],
        [{ userId: t.friend.id, role: AlbumUserRole.Owner }],
        t.friend.id,
      );
    await t.ctx.newAlbumUser({ albumId: nextSpaceId, userId: third.id, role: AlbumUserRole.Viewer });
    const origins = t.ctx.get(PartnerOriginRepository);
    await origins.startSpaceSync(nextSpaceId, third.id, false, 0);
    await origins.setSpaceLockedSync(nextSpaceId, t.friend.id, true);
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    await t.ctx.newAlbumAsset({ albumId: nextSpaceId, assetId: copyId });
    const onwardId = (await t.sut.copySpaceAsset(nextSpaceId, copyId, third.id))!;

    await t.detect(source.id, true);
    await expect(t.lockReasons(onwardId)).resolves.toEqual([AssetLockReason.Detected]);
    await t.enrichment.updateAssetEnrichment(t.ownerAuth, source.id, { action: AssetImageEnrichmentAction.MarkSafe });
    await t.runQueued();
    await expect(t.lockReasons(onwardId)).resolves.toEqual([]);
    await expect(t.flag(onwardId)).resolves.toBe(false);
  });

  it("keeps the member's own review of their copy", async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    await t.detect(source.id, true);
    await t.enrichment.unlockAssets(t.friendAuth, { ids: [copyId] });
    await t.runQueued();
    await expect(t.verdict(copyId)).resolves.toMatchObject({ review: { isNsfw: false } });

    await t.detect(source.id, false);
    await t.detect(source.id, true);
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);
    await expect(t.flag(copyId)).resolves.toBe(false);
    await expect(t.verdict(copyId)).resolves.toMatchObject({ review: { isNsfw: false } });
  });

  it('keeps the copy Locked when an update runs after a failed check cleared the source', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    await t.detect(source.id, true);
    await t.detect(source.id, new Error('model unavailable'));
    for (const field of [AssetOriginField.Sensitive, AssetOriginField.Tags]) {
      await t.propagate(source.id, field);
      await expect(t.lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
      await expect(t.flag(copyId)).resolves.toBe(true);
    }
  });

  it('keeps a safe verdict the member accepted for their copy', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    await t.enrichment.updateAssetEnrichment(t.friendAuth, copyId, {
      action: AssetImageEnrichmentAction.AcceptNsfwResult,
    });
    await expect(t.overridden(copyId)).resolves.toEqual([AssetOriginField.Sensitive]);

    await t.detect(source.id, true);
    await t.propagate(source.id, AssetOriginField.Tags);
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);
    await expect(t.verdict(copyId)).resolves.toMatchObject({ review: { isNsfw: false } });
  });

  it('keeps the inherited verdict when the copy saves its own description bookkeeping', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const nude = {
      status: 'success',
      modelName: 'test',
      updatedAt: new Date().toISOString(),
      result: {
        description: 'A nude portrait',
        tags: [],
        safety: { is_nsfw_likely: true, confidence: 'high', indicators: ['nudity'], reason: '' },
      },
    };
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    // both were described before, and only the copy still holds the description once the owner removes it
    for (const id of [source.id, copyId]) {
      await t.assets.upsertMetadata(id, [{ key: AssetMetadataKey.MlEnrichment, value: { description: nude } }]);
    }
    await t.assetService.deleteMetadataByKey(t.ownerAuth, source.id, AssetMetadataKey.MlEnrichment);
    await t.runQueued();
    await expect(t.flag(copyId)).resolves.toBe(false);
    await t.enrichment.updateAssetEnrichment(t.friendAuth, copyId, {
      action: AssetImageEnrichmentAction.ClearGeneratedTags,
    });
    await expect(t.flag(copyId)).resolves.toBe(false);
  });

  it("leaves the copy's own record of applied tags alone", async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    const result = (applied: string) => ({
      status: 'success',
      modelName: 'test',
      updatedAt: new Date().toISOString(),
      result: { isNsfw: true, score: 0.99, labels: {} },
      appliedTagHash: applied,
      appliedTagValues: [applied],
    });
    const write = (id: string, applied: string) =>
      t.assets.upsertMetadata(id, [{ key: AssetMetadataKey.MlEnrichment, value: { nsfwDetection: result(applied) } }]);
    await write(source.id, 'of-the-source');
    await t.propagate(source.id, AssetOriginField.Sensitive);
    await expect(t.verdict(copyId)).resolves.not.toHaveProperty('appliedTagValues');
    await write(copyId, 'of-the-copy');
    await t.propagate(source.id, AssetOriginField.Sensitive);
    await expect(t.verdict(copyId)).resolves.toMatchObject({
      result: { isNsfw: true },
      appliedTagHash: 'of-the-copy',
      appliedTagValues: ['of-the-copy'],
    });
  });

  it('saves a verdict only together with the update its copies need', async () => {
    const t = await setupLive();
    const source = await t.newItem();
    const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
    const jobs = t.ctx.getMock(JobRepository);
    const items = [
      {
        key: AssetMetadataKey.MlEnrichment,
        value: { nsfwDetection: { status: 'success', result: { isNsfw: true, score: 0.99, labels: {} } } },
      },
    ];
    const failQueue = () => {
      jobs.queueAll.mockRejectedValueOnce(new Error('queue down'));
      jobs.queueInTransaction.mockRejectedValueOnce(new Error('queue down'));
    };
    const reset = () => {
      jobs.queueAll.mockReset().mockResolvedValue();
      jobs.queueInTransaction.mockReset().mockResolvedValue();
    };

    failQueue();
    await expect(t.assetService.upsertMetadata(t.ownerAuth, source.id, { items })).rejects.toThrow('queue down');
    await expect(t.flag(source.id)).resolves.toBe(false);

    reset();
    failQueue();
    t.ctx
      .getMock(MachineLearningRepository)
      .detectNsfw.mockResolvedValueOnce({ isNsfw: true, score: 0.99, labels: {} });
    await expect(t.enrichment.detectLockedContent(source.id)).rejects.toThrow('queue down');
    await expect(t.flag(source.id)).resolves.toBe(false);

    reset();
    await t.detect(source.id, true);
    await expect(t.lockReasons(copyId)).resolves.toEqual([AssetLockReason.Detected]);
  });

  it("gives a partner's copy the flag without locking it", async () => {
    const t = await setupLive();
    await t.ctx.newPartner({ sharedById: t.owner.id, sharedWithId: t.friend.id });
    const source = await t.newItem();
    const copyId = (await t.sut.copyAsset(source.id, t.friend.id, t.owner.id))!;
    await t.detect(source.id, true);
    await expect(t.lockReasons(copyId)).resolves.toEqual([]);
    await expect(t.flag(copyId)).resolves.toBe(true);
  });

  describe('when the owner does not share Locked items with the space (FL-2445)', () => {
    const setupPrivate = async () => {
      const t = await setupLive();
      await t.ctx.get(PartnerOriginRepository).setSpaceLockedSync(t.spaceId, t.owner.id, false);
      const source = await t.newItem();
      const copyId = (await t.sut.copySpaceAsset(t.spaceId, source.id, t.friend.id))!;
      const describe = (description: string) =>
        db.updateTable('asset_exif').set({ description }).where('assetId', '=', source.id).execute();
      const description = async () =>
        (await db.selectFrom('asset_exif').select('description').where('assetId', '=', copyId).executeTakeFirst())
          ?.description;
      return { ...t, source, copyId, describe, description };
    };

    it('locks a delivered copy, sends nothing else, and unlocks and catches up once the item is safe', async () => {
      const t = await setupPrivate();
      await t.describe('before');
      await t.propagate(t.source.id, AssetOriginField.Description);
      await t.detect(t.source.id, true);
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([AssetLockReason.Detected]);
      await expect(t.flag(t.copyId)).resolves.toBe(false);
      await t.describe('while sensitive');
      await t.propagate(t.source.id, AssetOriginField.Description);
      await expect(t.description()).resolves.toBe('before');

      await t.enrichment.updateAssetEnrichment(t.ownerAuth, t.source.id, {
        action: AssetImageEnrichmentAction.MarkSafe,
      });
      await t.runQueued();
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([]);
      await expect(t.description()).resolves.toBe('while sensitive');
    });

    it('follows a lock the owner makes and removes, on to a copy of the copy', async () => {
      const t = await setupPrivate();
      const { user: third } = await t.ctx.newUser();
      await t.ctx.newPartner({ sharedById: t.friend.id, sharedWithId: third.id });
      const onwardId = (await t.sut.copyAsset(t.copyId, third.id, t.friend.id))!;
      await t.assetService.lock(t.ownerAuth, { ids: [t.source.id] });
      await t.runQueued();
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([AssetLockReason.Marked]);
      await expect(t.lockReasons(onwardId)).resolves.toEqual([AssetLockReason.Marked]);
      await t.enrichment.unlockAssets(t.ownerAuth, { ids: [t.source.id] });
      await t.runQueued();
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([]);
      await expect(t.lockReasons(onwardId)).resolves.toEqual([]);
    });

    it('leaves a copy alone that its member accepted as safe', async () => {
      const t = await setupPrivate();
      await t.enrichment.updateAssetEnrichment(t.friendAuth, t.copyId, {
        action: AssetImageEnrichmentAction.AcceptNsfwResult,
      });
      await t.detect(t.source.id, true);
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([]);

      // the review is about the sensitive flag only: the owner's lock still wins
      await t.assetService.lock(t.ownerAuth, { ids: [t.source.id] });
      await t.runQueued();
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([AssetLockReason.Marked]);
    });

    it("keeps a stack Locked for another item's own sensitive verdict", async () => {
      const t = await setupPrivate();
      const { asset: own } = await t.ctx.newAsset({ ownerId: t.friend.id });
      await t.ctx.newExif({ assetId: own.id, fileSizeInByte: 1234 });
      await t.ctx.newStack({ ownerId: t.friend.id }, [own.id, t.copyId]);
      await t.setSensitive(own.id, true);
      await t.assets.lock([own.id], AssetLockReason.Detected, null);

      await t.sut.copySpaceAsset(t.spaceId, t.source.id, t.friend.id);
      await t.propagate(t.source.id, AssetOriginField.Tags);
      await expect(t.lockReasons(own.id)).resolves.toEqual([AssetLockReason.Detected]);
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([AssetLockReason.Detected]);
    });

    it('unlocks a stack of copies only once every source may be shown', async () => {
      const t = await setupPrivate();
      const second = await t.newItem();
      const secondCopyId = (await t.sut.copySpaceAsset(t.spaceId, second.id, t.friend.id))!;
      await t.ctx.newStack({ ownerId: t.friend.id }, [t.copyId, secondCopyId]);
      await t.detect(second.id, true);
      await expect(t.lockReasons(t.copyId)).resolves.toHaveLength(1);

      await t.propagate(t.source.id, AssetOriginField.Tags);
      await expect(t.lockReasons(secondCopyId)).resolves.toHaveLength(1);

      await t.detect(second.id, false);
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([]);
      await expect(t.lockReasons(secondCopyId)).resolves.toEqual([]);
    });

    it('tells open sessions and Studio once the lock is committed, and open sessions about the unlock', async () => {
      const t = await setupPrivate();
      const { emit } = t.ctx.getMock(EventRepository);
      const websocket = t.ctx.getMock(WebsocketRepository);
      const locked: { ids: string[]; committed: boolean }[] = [];
      emit.mockImplementation(async (...[event, args]: unknown[]) => {
        if (event === 'AssetLocked') {
          const { assetIds } = args as { assetIds: string[] };
          locked.push({ ids: assetIds, committed: (await t.lockReasons(t.copyId)).length > 0 });
        }
      });

      await t.detect(t.source.id, true);
      expect(locked).toEqual([{ ids: [t.copyId], committed: true }]);
      expect(websocket.clientSendExcept).toHaveBeenCalledWith('on_asset_hidden', t.friend.id, [], t.copyId);
      expect(websocket.clientSend).not.toHaveBeenCalledWith('on_asset_update', t.friend.id, expect.anything());

      await t.detect(t.source.id, false);
      expect(websocket.clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        t.friend.id,
        expect.objectContaining({ id: t.copyId }),
      );
    });

    it('still never delivers a sensitive item', async () => {
      const t = await setupPrivate();
      const other = await t.newSensitiveItem();
      await expect(t.sut.copySpaceAsset(t.spaceId, other.id, t.friend.id)).resolves.toBeUndefined();
    });

    it("leaves a copy the member unlocked, and never removes the member's own lock", async () => {
      const t = await setupPrivate();
      await t.detect(t.source.id, true);
      await t.enrichment.unlockAssets(t.friendAuth, { ids: [t.copyId] });
      await t.runQueued();
      await t.propagate(t.source.id, AssetOriginField.Tags);
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([]);

      // as a copy joining a stack its member had locked: their lock, without an edit of the copy's own visibility
      const second = await t.newItem();
      const secondCopyId = (await t.sut.copySpaceAsset(t.spaceId, second.id, t.friend.id))!;
      await t.assets.lock([secondCopyId], AssetLockReason.Marked, t.friend.id);
      await t.propagate(second.id, AssetOriginField.Tags);
      await expect(t.lockReasons(secondCopyId)).resolves.toEqual([AssetLockReason.Marked]);
    });

    it('locks copies delivered before the upgrade when the server starts, once', async () => {
      const t = await setupPrivate();
      await t.setSensitive(t.source.id, true);
      const queueAll = t.ctx.getMock(JobRepository).queueAll;
      const queued = () =>
        queueAll.mock.calls
          .flatMap(([items]) => items)
          .filter(({ data }) => (data as { sourceId?: string }).sourceId === t.source.id);
      queueAll.mockClear();
      await t.sut.onBootstrapLockSpaceCopies();
      expect(queued()).toHaveLength(1);
      await t.runQueued();
      await expect(t.lockReasons(t.copyId)).resolves.toEqual([AssetLockReason.Detected]);
      await t.sut.onBootstrapLockSpaceCopies();
      expect(queued()).toEqual([]);
    });
  });
});
