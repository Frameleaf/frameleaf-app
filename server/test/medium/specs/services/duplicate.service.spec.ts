import { Kysely, sql } from 'kysely';
import { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { BulkIdErrorReason, BulkIdResponseDto } from 'src/dtos/asset-ids.response.dto.js';
import { AssetStatus, AssetType, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { DuplicateService } from 'src/services/duplicate.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { defaultDevelopRecipe } from 'src/utils/develop-recipe.js';
import { MediumTestContext, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

type SeedAssetInput = {
  ownerId: string;
  duplicateId?: string;
  isFavorite?: boolean;
  visibility?: AssetVisibility;
  originalFileName?: string;
};

type SeedExifInput = {
  rating?: number;
  description?: string;
  latitude?: number;
  longitude?: number;
  fileSizeInByte?: number;
};

let sharedDb: Kysely<DB>;

const createDuplicateHarness = (db?: Kysely<DB>) => {
  const harness = newMediumService(DuplicateService, {
    database: db ?? sharedDb,
    real: [
      AccessRepository,
      AlbumRepository,
      AssetDevelopRepository,
      AssetRepository,
      ConfigRepository,
      DuplicateRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });

  const { ctx } = harness;
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  ctx.getMock(JobRepository).queueInTransaction.mockResolvedValue();
  ctx.getMock(JobRepository).removeJob.mockResolvedValue();
  ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();

  return harness;
};

const seedDuplicateEntry = async (
  ctx: MediumTestContext,
  assetInput: SeedAssetInput,
  exifInput: SeedExifInput = {},
) => {
  // Identical timestamps represent copies of the same capture; offset timestamps denote burst frames.
  const { asset } = await ctx.newAsset({
    localDateTime: new Date('2026-01-01'),
    ...assetInput,
  });
  await ctx.newExif({ assetId: asset.id, fileSizeInByte: 1000, ...exifInput });
  return asset;
};

const createUserTag = (ctx: MediumTestContext, userId: string, value: string) =>
  ctx.get(TagRepository).create({ userId, value });

const assertGroupResolved = (results: BulkIdResponseDto[], duplicateId: string) => {
  expect(results).toEqual([{ id: duplicateId, success: true }]);
};

const applyScopedConfig = async (
  ctx: MediumTestContext,
  transform: (
    current: Awaited<ReturnType<MediumTestContext['getConfig']>>,
  ) => Awaited<ReturnType<MediumTestContext['getConfig']>>,
) => {
  const original = await ctx.getConfig();
  onTestFinished(async () => {
    await ctx.updateConfig(original);
    clearConfigCache();
  });
  await ctx.updateConfig(transform(original));
  clearConfigCache();
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

beforeEach(() => {
  clearConfigCache();
});

describe(DuplicateService.name, () => {
  describe('getDuplicates', () => {
    it('returns an empty list when the account has no duplicate groups', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      await expect(sut.getDuplicates(auth)).resolves.toEqual([]);
    });

    it('suggests keeping the largest file in a duplicate group', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const smaller = await seedDuplicateEntry(
        ctx,
        { ownerId: user.id, duplicateId: groupId },
        { fileSizeInByte: 1000 },
      );
      const larger = await seedDuplicateEntry(
        ctx,
        { ownerId: user.id, duplicateId: groupId },
        { fileSizeInByte: 2000 },
      );

      const auth = factory.auth({ user: { id: user.id } });
      const groups = await sut.getDuplicates(auth);

      expect(groups).toHaveLength(1);
      expect(groups[0].duplicateId).toBe(groupId);
      expect(groups[0].assets.map((item) => item.id).sort()).toEqual([smaller.id, larger.id].sort());
      expect(groups[0].suggestedKeepAssetIds).toEqual([larger.id]);
    });

    it.each(['HEIC', 'HEIF', 'HIF'])(
      'prefers a smaller %s original even when preferOriginalFormat is disabled',
      async (ext) => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const highEfficiency = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId, originalFileName: `capture.${ext}` },
          { fileSizeInByte: 1000 },
        );
        const jpegCopy = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId, originalFileName: 'capture.JPG' },
          { fileSizeInByte: 10_000 },
        );

        await applyScopedConfig(ctx, (cfg) => ({
          ...cfg,
          machineLearning: {
            ...cfg.machineLearning,
            duplicateDetection: {
              ...cfg.machineLearning.duplicateDetection,
              preferOriginalFormat: false,
            },
          },
        }));

        const auth = factory.auth({ user: { id: user.id } });
        const [group] = await sut.getDuplicates(auth);
        expect(group.suggestedKeepAssetIds).toEqual([highEfficiency.id]);
        expect(group.reviewRequiredReasons).toBeUndefined();

        const resolution = await sut.resolve(auth, {
          groups: [
            {
              duplicateId: groupId,
              keepAssetIds: group.suggestedKeepAssetIds,
              trashAssetIds: [jpegCopy.id],
            },
          ],
        });
        assertGroupResolved(resolution, groupId);

        const assetRepo = ctx.get(AssetRepository);
        await expect(assetRepo.getById(highEfficiency.id)).resolves.toMatchObject({ deletedAt: null });
        await expect(assetRepo.getById(jpegCopy.id)).resolves.toMatchObject({ deletedAt: expect.any(Date) });
      },
    );

    it.each(['edited-copy', 'develop-history', 'distinct-motion'])(
      'blocks disposal when a candidate duplicate carries %s',
      async (reviewReason) => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const heicOriginal = await seedDuplicateEntry(ctx, {
          ownerId: user.id,
          duplicateId: groupId,
          originalFileName: 'capture.HEIC',
        });
        const jpegCopy = await seedDuplicateEntry(ctx, {
          ownerId: user.id,
          duplicateId: groupId,
          originalFileName: 'capture.jpg',
        });

        const assetRepo = ctx.get(AssetRepository);
        if (reviewReason === 'edited-copy') {
          await assetRepo.update({ id: jpegCopy.id, isEdited: true });
        } else if (reviewReason === 'develop-history') {
          const developRepo = ctx.get(AssetDevelopRepository);
          const rev = await developRepo.create({
            assetId: jpegCopy.id,
            ownerId: user.id,
            recipe: defaultDevelopRecipe(),
            recipeVersion: 1,
            label: null,
            status: AssetDevelopRevisionStatus.Saved,
          });
          await developRepo.requestCancel(rev.id);
          await developRepo.update(rev.id, { status: AssetDevelopRevisionStatus.Cancelled });
          await developRepo.setCurrent(jpegCopy.id, null);
        } else {
          const { asset: liveClip } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
          await assetRepo.update({ id: jpegCopy.id, livePhotoVideoId: liveClip.id });
        }

        const snapshotBefore = await assetRepo.getById(jpegCopy.id);
        const auth = factory.auth({ user: { id: user.id } });
        const [group] = await sut.getDuplicates(auth);

        expect(group.suggestedKeepAssetIds).toEqual([heicOriginal.id]);
        expect(group.reviewRequiredReasons).toContain(reviewReason);

        await expect(
          sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [heicOriginal.id], trashAssetIds: [jpegCopy.id] }],
          }),
        ).resolves.toEqual([
          expect.objectContaining({ id: groupId, success: false, error: BulkIdErrorReason.VALIDATION }),
        ]);

        await expect(assetRepo.getById(jpegCopy.id)).resolves.toMatchObject({
          duplicateId: groupId,
          deletedAt: null,
          checksum: snapshotBefore!.checksum,
          livePhotoVideoId: snapshotBefore!.livePhotoVideoId,
        });
        expect(ctx.getMock(JobRepository).queueInTransaction).not.toHaveBeenCalled();
      },
    );

    it('leaves suggested keepers empty for distinct burst frames even when one is HEIC', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId, originalFileName: 'frame-1.HEIC' });
      const nextFrame = await seedDuplicateEntry(ctx, {
        ownerId: user.id,
        duplicateId: groupId,
        originalFileName: 'frame-2.JPG',
      });
      await ctx.get(AssetRepository).update({
        id: nextFrame.id,
        localDateTime: new Date('2026-01-01T00:00:01Z'),
      });

      const [group] = await sut.getDuplicates(factory.auth({ user: { id: user.id } }));
      expect(group.suggestedKeepAssetIds).toEqual([]);
    });

    it('surfaces recommendations while blocking resolution when develop revision storage is unavailable', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const heicOriginal = await seedDuplicateEntry(ctx, {
        ownerId: user.id,
        duplicateId: groupId,
        originalFileName: 'capture.HEIC',
      });
      const jpegCopy = await seedDuplicateEntry(ctx, {
        ownerId: user.id,
        duplicateId: groupId,
        originalFileName: 'capture.JPG',
      });

      await sql`ALTER TABLE asset_develop_revision RENAME TO unavailable_develop_evidence`.execute(sharedDb);
      try {
        const auth = factory.auth({ user: { id: user.id } });
        const [group] = await sut.getDuplicates(auth);

        expect(group.suggestedKeepAssetIds).toEqual([heicOriginal.id]);
        expect(group.reviewRequiredReasons).toEqual(['evidence-unavailable']);

        await expect(
          sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [heicOriginal.id], trashAssetIds: [jpegCopy.id] }],
          }),
        ).resolves.toEqual([expect.objectContaining({ id: groupId, success: false })]);

        await expect(ctx.get(AssetRepository).getById(jpegCopy.id)).resolves.toMatchObject({
          duplicateId: groupId,
          deletedAt: null,
        });
        expect(ctx.getMock(JobRepository).queueInTransaction).not.toHaveBeenCalled();
      } finally {
        await sql`ALTER TABLE unavailable_develop_evidence RENAME TO asset_develop_revision`.execute(sharedDb);
      }
    });

    it('excludes duplicate groups belonging to other accounts', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user: owner } = await ctx.newUser();
      const { user: bystander } = await ctx.newUser();
      const groupId = factory.uuid();

      await seedDuplicateEntry(ctx, { ownerId: owner.id, duplicateId: groupId });
      await seedDuplicateEntry(ctx, { ownerId: owner.id, duplicateId: groupId });

      const bystanderAuth = factory.auth({ user: { id: bystander.id } });
      await expect(sut.getDuplicates(bystanderAuth)).resolves.toEqual([]);
    });

    it('clears duplicateId from singleton groups and omits them from results', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const soloAsset = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const auth = factory.auth({ user: { id: user.id } });

      await expect(sut.getDuplicates(auth)).resolves.toEqual([]);
      await expect(ctx.get(AssetRepository).getById(soloAsset.id)).resolves.toMatchObject({ duplicateId: null });
    });
  });

  describe('resolve', () => {
    it('throws when the requested duplicate group does not exist', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      await expect(
        sut.resolve(auth, { groups: [{ duplicateId: factory.uuid(), keepAssetIds: [], trashAssetIds: [] }] }),
      ).rejects.toThrow('Not found or no duplicate.delete access');
    });

    it('throws when the requested duplicate group belongs to another account', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const groupId = factory.uuid();

      const first = await seedDuplicateEntry(ctx, { ownerId: owner.id, duplicateId: groupId });
      const second = await seedDuplicateEntry(ctx, { ownerId: owner.id, duplicateId: groupId });

      const outsiderAuth = factory.auth({ user: { id: outsider.id } });
      await expect(
        sut.resolve(outsiderAuth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [first.id], trashAssetIds: [second.id] }],
        }),
      ).rejects.toThrow('Not found or no duplicate.delete access');
    });

    it('clears duplicateId on the retained asset and moves rejected assets to trash', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const retained = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const discarded = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(
        sut.resolve(auth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [retained.id], trashAssetIds: [discarded.id] }],
        }),
      ).resolves.toEqual([{ id: groupId, success: true }]);

      const assetRepo = ctx.get(AssetRepository);
      await expect(assetRepo.getById(retained.id)).resolves.toMatchObject({
        duplicateId: null,
        deletedAt: null,
      });
      await expect(assetRepo.getById(discarded.id)).resolves.toMatchObject({
        duplicateId: null,
        status: AssetStatus.Trashed,
      });
    });

    it('emits AssetTrashAll with the trashed asset identifiers', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const retained = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const discarded = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

      const auth = factory.auth({ user: { id: user.id } });
      const results = await sut.resolve(auth, {
        groups: [{ duplicateId: groupId, keepAssetIds: [retained.id], trashAssetIds: [discarded.id] }],
      });
      assertGroupResolved(results, groupId);

      expect(ctx.getMock(EventRepository).emit).toHaveBeenCalledWith('AssetTrashAll', {
        assetIds: [discarded.id],
        userId: user.id,
      });
    });

    it('returns a validation error when an asset appears in both keepAssetIds and trashAssetIds', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const conflict = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(
        sut.resolve(auth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [conflict.id], trashAssetIds: [conflict.id] }],
        }),
      ).resolves.toEqual([
        {
          id: groupId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'An asset cannot be in both keepAssetIds and trashAssetIds',
        },
      ]);
    });

    it('returns a validation error when not all group members are accounted for', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const first = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const second = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(
        sut.resolve(auth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [first.id], trashAssetIds: [second.id] }],
        }),
      ).resolves.toEqual([
        {
          id: groupId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'Every asset must be in either keepAssetIds or trashAssetIds',
        },
      ]);
    });

    it('rejects asset IDs outside the group without mutating records or dispatching side effects', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const memberA = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const memberB = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const unrelated = await seedDuplicateEntry(ctx, { ownerId: user.id });

      const assetRepo = ctx.get(AssetRepository);
      const trackedIds = [memberA.id, memberB.id, unrelated.id];
      const beforeState = await Promise.all(trackedIds.map((id) => assetRepo.getById(id)));

      const auth = factory.auth({ user: { id: user.id } });
      await expect(
        sut.resolve(auth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [memberA.id], trashAssetIds: [unrelated.id] }],
        }),
      ).resolves.toEqual([
        {
          id: groupId,
          success: false,
          error: BulkIdErrorReason.NOT_FOUND,
          errorMessage: 'One or more assetIds are not part of this duplicate group',
        },
      ]);

      const afterState = await Promise.all(trackedIds.map((id) => assetRepo.getById(id)));
      expect(afterState).toEqual(beforeState);
      expect(ctx.getMock(JobRepository).queueAll).not.toHaveBeenCalled();
      expect(ctx.getMock(EventRepository).emit).not.toHaveBeenCalled();
    });

    it('trashes every member of a group when keepAssetIds is empty', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupId = factory.uuid();

      const first = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
      const second = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(
        sut.resolve(auth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [], trashAssetIds: [first.id, second.id] }],
        }),
      ).resolves.toEqual([{ id: groupId, success: true }]);

      const assetRepo = ctx.get(AssetRepository);
      for (const entry of [first, second]) {
        await expect(assetRepo.getById(entry.id)).resolves.toMatchObject({
          duplicateId: null,
          status: AssetStatus.Trashed,
        });
      }
    });

    it('returns NO_PERMISSION when asked to trash an asset owned by another user', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user: caller } = await ctx.newUser();
      const { user: peer } = await ctx.newUser();
      const groupId = factory.uuid();

      const callerAsset = await seedDuplicateEntry(ctx, { ownerId: caller.id, duplicateId: groupId });
      const peerAsset = await seedDuplicateEntry(ctx, { ownerId: peer.id, duplicateId: groupId });

      const auth = factory.auth({ user: { id: caller.id } });
      await expect(
        sut.resolve(auth, {
          groups: [{ duplicateId: groupId, keepAssetIds: [callerAsset.id], trashAssetIds: [peerAsset.id] }],
        }),
      ).resolves.toEqual([
        {
          id: groupId,
          success: false,
          error: BulkIdErrorReason.NO_PERMISSION,
          errorMessage: 'No permission to delete assets',
        },
      ]);

      await expect(ctx.get(AssetRepository).getById(peerAsset.id)).resolves.toMatchObject({ deletedAt: null });
    });

    it('resolves multiple duplicate groups in a single batch call', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const groupOneId = factory.uuid();
      const groupTwoId = factory.uuid();

      const keepOne = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupOneId });
      const trashOne = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupOneId });
      const keepTwo = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupTwoId });
      const trashTwo = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupTwoId });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(
        sut.resolve(auth, {
          groups: [
            { duplicateId: groupOneId, keepAssetIds: [keepOne.id], trashAssetIds: [trashOne.id] },
            { duplicateId: groupTwoId, keepAssetIds: [keepTwo.id], trashAssetIds: [trashTwo.id] },
          ],
        }),
      ).resolves.toEqual([
        { id: groupOneId, success: true },
        { id: groupTwoId, success: true },
      ]);

      const assetRepo = ctx.get(AssetRepository);
      await expect(assetRepo.getById(trashOne.id)).resolves.toMatchObject({ status: AssetStatus.Trashed });
      await expect(assetRepo.getById(trashTwo.id)).resolves.toMatchObject({ status: AssetStatus.Trashed });
    });

    it('processes valid groups even when another group in the same batch fails validation', async () => {
      const { sut, ctx } = createDuplicateHarness();
      const { user } = await ctx.newUser();
      const validGroupId = factory.uuid();
      const incompleteGroupId = factory.uuid();

      const validKeep = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: validGroupId });
      const validTrash = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: validGroupId });
      const partialKeep = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: incompleteGroupId });
      await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: incompleteGroupId });

      const auth = factory.auth({ user: { id: user.id } });
      const outcome = await sut.resolve(auth, {
        groups: [
          { duplicateId: validGroupId, keepAssetIds: [validKeep.id], trashAssetIds: [validTrash.id] },
          { duplicateId: incompleteGroupId, keepAssetIds: [partialKeep.id], trashAssetIds: [] },
        ],
      });

      expect(outcome).toEqual([
        { id: validGroupId, success: true },
        {
          id: incompleteGroupId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'Every asset must be in either keepAssetIds or trashAssetIds',
        },
      ]);

      await expect(ctx.get(AssetRepository).getById(validTrash.id)).resolves.toMatchObject({
        status: AssetStatus.Trashed,
      });
    });

    describe('metadata merging', () => {
      it('propagates favorite status from trashed duplicates onto the keeper', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId, isFavorite: false });
        const discarded = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId, isFavorite: true });

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        await expect(ctx.get(AssetRepository).getById(keeper.id)).resolves.toMatchObject({
          isFavorite: true,
          duplicateId: null,
        });
      });

      it('applies the most restrictive visibility from the group onto the keeper', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, {
          ownerId: user.id,
          duplicateId: groupId,
          visibility: AssetVisibility.Timeline,
        });
        const discarded = await seedDuplicateEntry(ctx, {
          ownerId: user.id,
          duplicateId: groupId,
          visibility: AssetVisibility.Archive,
        });

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        await expect(ctx.get(AssetRepository).getById(keeper.id)).resolves.toMatchObject({
          visibility: AssetVisibility.Archive,
          duplicateId: null,
        });
      });

      it('keeps the highest star rating across the group on the keeper', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId }, { rating: 1 });
        const discarded = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId }, { rating: 5 });

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        const updated = await ctx.get(AssetRepository).getById(keeper.id, { exifInfo: true });
        expect(updated?.exifInfo).toMatchObject({ rating: 5 });
      });

      it('combines distinct description lines from keeper and trashed assets', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId },
          { description: 'from keeper' },
        );
        const discarded = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId },
          { description: 'from trashed' },
        );

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        const updated = await ctx.get(AssetRepository).getById(keeper.id, { exifInfo: true });
        expect(updated?.exifInfo?.description?.split('\n').sort()).toEqual(['from keeper', 'from trashed']);
      });

      it('keeps every private note, on each copy that stays (FL-2490)', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const duplicateId = factory.uuid();
        const entry = { ownerId: user.id, duplicateId };
        const [first, second, third, fourth] = [
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, entry),
        ];
        const assets = ctx.get(AssetRepository);
        await assets.setNote(first.id, 'Print this');
        await assets.setNote(third.id, 'Ask Nora');
        await assets.setNote(fourth.id, 'Print this');

        const auth = factory.auth({ user: { id: user.id } });
        const keepAssetIds = [first.id, second.id];
        const trashAssetIds = [third.id, fourth.id];
        assertGroupResolved(
          await sut.resolve(auth, { groups: [{ duplicateId, keepAssetIds, trashAssetIds }] }),
          duplicateId,
        );

        await expect(assets.getNote(first.id)).resolves.toBe('Print this\n\nAsk Nora');
        await expect(assets.getNote(second.id)).resolves.toContain('Ask Nora');
        // a copy taken back out of the trash still has its own
        await expect(assets.getNote(third.id)).resolves.toBe('Ask Nora');
      });

      it('never moves the note of a Locked copy to one that opens without the PIN (FL-2490)', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const duplicateId = factory.uuid();
        const entry = { ownerId: user.id, duplicateId };
        const [first, second, locked] = [
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, { ...entry, visibility: AssetVisibility.Locked }),
        ];
        const assets = ctx.get(AssetRepository);
        await assets.setNote(locked.id, 'Ask Nora');
        const auth = factory.auth({ user: { id: user.id }, session: { hasElevatedPermission: true } });
        const resolve = (keepAssetIds: string[], trashAssetIds: string[]) =>
          sut.resolve(auth, { groups: [{ duplicateId, keepAssetIds, trashAssetIds }] });

        await expect(resolve([first.id, second.id], [locked.id])).resolves.toEqual([
          expect.objectContaining({ success: false, error: BulkIdErrorReason.VALIDATION }),
        ]);
        await expect(assets.getNote(first.id)).resolves.toBe('');
        await expect(assets.getById(locked.id)).resolves.toMatchObject({ deletedAt: null });

        // one kept copy becomes Locked itself
        assertGroupResolved(await resolve([first.id], [second.id, locked.id]), duplicateId);
        await expect(assets.getNote(first.id)).resolves.toBe('Ask Nora');
        const locks = await ctx.database
          .selectFrom('asset_lock')
          .select('assetId')
          .where('assetId', 'in', [first.id, second.id])
          .execute();
        expect(locks).toEqual([{ assetId: first.id }]);
      });

      it('counts a copy hidden by a person marked Locked as Locked, whoever asks (FL-2490)', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const duplicateId = factory.uuid();
        const entry = { ownerId: user.id, duplicateId };
        const [first, second, hidden] = [
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, entry),
          await seedDuplicateEntry(ctx, entry),
        ];
        const { person } = await ctx.newPerson({ ownerId: user.id });
        const personIds = [person.personGroupId!];
        await ctx.newAssetFace({ assetId: hidden.id, personGroupId: person.personGroupId });
        await ctx.database
          .insertInto('user_metadata')
          .values({
            userId: user.id,
            key: UserMetadataKey.Preferences,
            value: { privacy: { suppression: { tagIds: [], personIds, petIds: [], scope: 'owned' } } },
          } as never)
          .execute();
        const assets = ctx.get(AssetRepository);
        await assets.setNote(hidden.id, 'Ask Nora');
        // as the background job asks: the PIN's rights, and no word of the owner's rules
        const auth = factory.auth({ user: { id: user.id }, session: { hasElevatedPermission: true } });
        const resolve = (keepAssetIds: string[], trashAssetIds: string[]) =>
          sut.resolve(auth, { groups: [{ duplicateId, keepAssetIds, trashAssetIds }] });

        await expect(resolve([first.id, second.id], [hidden.id])).resolves.toEqual([
          expect.objectContaining({ success: false, errorMessage: expect.stringContaining('private note') }),
        ]);
        await expect(assets.getNote(first.id)).resolves.toBe('');

        // the one kept copy has not that person in it: it is locked before it takes the note
        assertGroupResolved(await resolve([first.id], [second.id, hidden.id]), duplicateId);
        await expect(assets.getNote(first.id)).resolves.toBe('Ask Nora');
        await expect(
          ctx.database.selectFrom('asset_lock').select('assetId').where('assetId', '=', first.id).execute(),
        ).resolves.toHaveLength(1);
      });

      it('copies coordinates onto the keeper when no conflicting location exists', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
        const discarded = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId },
          { latitude: 40.7128, longitude: -74.006 },
        );

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        const updated = await ctx.get(AssetRepository).getById(keeper.id, { exifInfo: true });
        expect(updated?.exifInfo).toMatchObject({ latitude: 40.7128, longitude: -74.006 });
      });

      it('preserves the keeper coordinates when duplicate assets have conflicting locations', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId },
          { latitude: 1, longitude: 1 },
        );
        const discarded = await seedDuplicateEntry(
          ctx,
          { ownerId: user.id, duplicateId: groupId },
          { latitude: 2, longitude: 2 },
        );

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        const updated = await ctx.get(AssetRepository).getById(keeper.id, { exifInfo: true });
        expect(updated?.exifInfo).toMatchObject({ latitude: 1, longitude: 1 });
      });

      it('ensures the keeper belongs to every album associated with the duplicate group', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
        const discarded = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

        const { album: primaryAlbum } = await ctx.newAlbum({ ownerId: user.id }, [keeper.id]);
        const { album: secondaryAlbum } = await ctx.newAlbum({ ownerId: user.id }, [discarded.id]);

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        const albumRepo = ctx.get(AlbumRepository);
        await expect(albumRepo.getAssetIds(primaryAlbum.id, [keeper.id])).resolves.toEqual(new Set([keeper.id]));
        await expect(albumRepo.getAssetIds(secondaryAlbum.id, [keeper.id])).resolves.toEqual(new Set([keeper.id]));
      });

      it('unions tags from all group members onto the keeper', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
        const discarded = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

        const firstTag = await createUserTag(ctx, user.id, 'tag1');
        const secondTag = await createUserTag(ctx, user.id, 'tag2');
        await ctx.newTagAsset({ tagIds: [firstTag.id], assetIds: [keeper.id] });
        await ctx.newTagAsset({ tagIds: [secondTag.id], assetIds: [discarded.id] });

        const auth = factory.auth({ user: { id: user.id } });
        assertGroupResolved(
          await sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [discarded.id] }],
          }),
          groupId,
        );

        const updated = await ctx.get(AssetRepository).getById(keeper.id, { tags: true });
        expect(updated?.tags?.map((entry) => entry.id).sort()).toEqual([firstTag.id, secondTag.id].sort());
      });

      it('skips metadata merging when more than one keeper is retained', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const firstKeeper = await seedDuplicateEntry(ctx, {
          ownerId: user.id,
          duplicateId: groupId,
          isFavorite: false,
        });
        const secondKeeper = await seedDuplicateEntry(ctx, {
          ownerId: user.id,
          duplicateId: groupId,
          isFavorite: true,
        });

        const auth = factory.auth({ user: { id: user.id } });
        await expect(
          sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [firstKeeper.id, secondKeeper.id], trashAssetIds: [] }],
          }),
        ).resolves.toEqual([{ id: groupId, success: true }]);

        await expect(ctx.get(AssetRepository).getById(firstKeeper.id)).resolves.toMatchObject({
          isFavorite: false,
          duplicateId: null,
        });
      });
    });

    describe('when trash is disabled', () => {
      it('permanently deletes rejected duplicates and emits AssetDeleteAll', async () => {
        const { sut, ctx } = createDuplicateHarness();
        const { user } = await ctx.newUser();
        const groupId = factory.uuid();

        const keeper = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });
        const removed = await seedDuplicateEntry(ctx, { ownerId: user.id, duplicateId: groupId });

        await applyScopedConfig(ctx, (cfg) => ({
          ...cfg,
          trash: { ...cfg.trash, enabled: false },
        }));

        const auth = factory.auth({ user: { id: user.id } });
        await expect(
          sut.resolve(auth, {
            groups: [{ duplicateId: groupId, keepAssetIds: [keeper.id], trashAssetIds: [removed.id] }],
          }),
        ).resolves.toEqual([{ id: groupId, success: true }]);

        await expect(ctx.get(AssetRepository).getById(removed.id)).resolves.toMatchObject({
          duplicateId: null,
          status: AssetStatus.Deleted,
        });
        expect(ctx.getMock(EventRepository).emit).toHaveBeenCalledWith('AssetDeleteAll', {
          assetIds: [removed.id],
          userId: user.id,
        });
      });
    });
  });
});
