import * as nestCommon from '@nestjs/common';
import type { MapAsset } from 'src/dtos/asset-response.dto.js';
import * as assetIdsDto from 'src/dtos/asset-ids.response.dto.js';
import * as enumMod from 'src/enum.js';
import * as duplicateServiceMod from 'src/services/duplicate.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { DUPLICATE_DISPOSAL_REFUSALS } from 'src/utils/duplicate-review.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as authStubMod from 'test/fixtures/auth.stub.js';
import * as mappersMod from 'test/mappers.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const { BadRequestException } = nestCommon;
const { BulkIdErrorReason } = assetIdsDto;
const { AssetType, AssetVisibility, JobName, JobStatus, SystemMetadataKey, UserMetadataKey } = enumMod;
const { DuplicateService } = duplicateServiceMod;
const { AssetFactory } = assetFactoryMod;
const { authStub } = authStubMod;
const { getForDuplicate } = mappersMod;
const { newUuid } = smallFactoryMod;
vi.useFakeTimers();
/** A minute of 4-frame scenes from `seed`, as stored. */
const timeline = (seed: number) => ({
  durationMs: 60_000,
  hashes: Array.from({ length: 120 }, (_, index) =>
    BigInt.asIntN(64, BigInt(seed * 1000 + Math.floor(index / 4) + 1) * 0x9e_37_79_b9_7f_4a_7c_15n).toString(),
  ),
});
const hasEmbedding = buildEmbeddingFixture();
const hasDupe = buildDupeFixture(hasEmbedding);
describe('DuplicateService', runDuplicateServiceSpecs);
function runDuplicateServiceSpecs() {
  let sut!: InstanceType<typeof DuplicateService>;
  let mocks!: ServiceMocks;
  beforeEach(resetDuplicateMocks);
  function resetDuplicateMocks() {
    const harness = newTestService(DuplicateService);
    sut = harness.sut;
    mocks = harness.mocks;
    mocks.assetDevelop.getAssetIdsWithHistory.mockResolvedValue(new Set());
    mocks.duplicateRepository.getDamagedIds.mockResolvedValue(new Set());
    mocks.duplicateRepository.getFileContents.mockResolvedValue(new Map());
    mocks.duplicateRepository.findMotionTransfer.mockResolvedValue(undefined);
    mocks.duplicateRepository.findMotionTransfers.mockResolvedValue(new Map());
    mocks.duplicateRepository.withResolutionLock.mockImplementation((_id, callback) => callback(undefined as never));
    mocks.duplicateRepository.recordICloudSuccessor.mockResolvedValue(undefined as never);
  }
  const ctx = () => ({ service: sut, deps: mocks });
  describe('listing duplicate groups (getDuplicates)', runGetDuplicateSpecs);
  function runGetDuplicateSpecs() {
    it('says which groups are the very same file, whatever checksum each photo carries (FL-2090)', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const group = (duplicateId: string) => {
        const assets = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
        return { duplicateId, assets: assets.map((asset) => getForDuplicate(asset)) };
      };
      const [same, differ, unread] = [group('same'), group('differ'), group('unread')];
      mocks.duplicateRepository.getAll.mockResolvedValue([same, differ, unread]);
      mocks.duplicateRepository.getFileContents.mockResolvedValue(
        new Map([
          [same.assets[0].id, 'x:1'],
          [same.assets[1].id, 'x:1'],
          [differ.assets[0].id, 'x:1'],
          [differ.assets[1].id, 'y:1'],
          [unread.assets[0].id, 'x:1'],
        ]),
      );

      const groups = await sut.getDuplicates(authStub.admin);
      expect(groups.map(({ duplicateId, identical }) => [duplicateId, identical])).toEqual([
        ['same', true],
        ['differ', undefined],
        ['unread', undefined],
      ]);

      // without the evidence nothing is called identical, and the review still opens
      mocks.duplicateRepository.getFileContents.mockRejectedValue(new Error('unavailable'));
      expect((await sut.getDuplicates(authStub.admin)).some(({ identical }) => identical)).toBe(false);
    });

    it('prefers a smaller HEIC and reports motion that still requires review', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const heic = AssetFactory.from({ originalFileName: 'capture.HEIC' }).exif({ fileSizeInByte: 1000 }).build();
      const jpeg = AssetFactory.from({ originalFileName: 'capture.jpg', livePhotoVideoId: 'motion' })
        .exif({ fileSizeInByte: 9000 })
        .build();
      mocks.duplicateRepository.getAll.mockResolvedValue([
        { duplicateId: 'group', assets: [getForDuplicate(jpeg), getForDuplicate(heic)] },
      ]);
      const [group] = await sut.getDuplicates(authStub.admin);
      expect(group.suggestedKeepAssetIds).toEqual([heic.id]);
      expect(group.reviewRequiredReasons).toEqual(['distinct-motion']);
    });

    it('requires review when Develop history evidence is unavailable', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const asset = AssetFactory.from().exif().build();
      mocks.duplicateRepository.getAll.mockResolvedValue([{ duplicateId: 'group', assets: [getForDuplicate(asset)] }]);
      mocks.assetDevelop.getAssetIdsWithHistory.mockRejectedValue(new Error('unavailable'));
      const [group] = await sut.getDuplicates(authStub.admin);
      expect(group.reviewRequiredReasons).toEqual(['evidence-unavailable']);
    });

    it('never suggests a damaged copy, and suggests none when every copy is damaged (FL-1660)', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const raw = AssetFactory.from({ originalFileName: 'capture.DNG' }).exif().build();
      const jpeg = AssetFactory.from({ originalFileName: 'capture.jpg' }).exif().build();
      const assets = [getForDuplicate(raw), getForDuplicate(jpeg)];
      mocks.duplicateRepository.getAll.mockResolvedValue([{ duplicateId: 'group', assets }]);

      mocks.duplicateRepository.getDamagedIds.mockResolvedValue(new Set([raw.id]));
      let [group] = await sut.getDuplicates(authStub.admin);
      expect(group.suggestedKeepAssetIds).toEqual([jpeg.id]);
      expect(group.reviewRequiredReasons).toBeUndefined();

      mocks.duplicateRepository.getDamagedIds.mockResolvedValue(new Set([raw.id, jpeg.id]));
      [group] = await sut.getDuplicates(authStub.admin);
      expect(group.suggestedKeepAssetIds).toEqual([]);
    });

    it('requires review when file health evidence is unavailable (FL-1660)', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const assets = [AssetFactory.from().exif().build(), AssetFactory.from().exif().build()];
      mocks.duplicateRepository.getAll.mockResolvedValue([
        { duplicateId: 'group', assets: assets.map((asset) => getForDuplicate(asset)) },
      ]);
      mocks.duplicateRepository.getDamagedIds.mockRejectedValue(new Error('unavailable'));
      const [group] = await sut.getDuplicates(authStub.admin);
      expect(group.suggestedKeepAssetIds).toEqual([]);
      expect(group.reviewRequiredReasons).toEqual(['evidence-unavailable']);
    });

    it('keeps file health evidence when Develop history is unavailable (FL-1660)', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const raw = AssetFactory.from({ originalFileName: 'capture.DNG' }).exif().build();
      const jpeg = AssetFactory.from({ originalFileName: 'capture.jpg' }).exif().build();
      mocks.duplicateRepository.getAll.mockResolvedValue([
        { duplicateId: 'group', assets: [getForDuplicate(raw), getForDuplicate(jpeg)] },
      ]);
      mocks.assetDevelop.getAssetIdsWithHistory.mockRejectedValue(new Error('unavailable'));
      mocks.duplicateRepository.getDamagedIds.mockResolvedValue(new Set([raw.id]));
      const [group] = await sut.getDuplicates(authStub.admin);
      expect(group.suggestedKeepAssetIds).toEqual([jpeg.id]);
      expect(group.reviewRequiredReasons).toEqual(['evidence-unavailable']);
    });

    it('permits a verified motion transfer without pretending the keeper is already paired', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const heic = AssetFactory.from({ originalFileName: 'capture.HEIC' }).exif().build();
      const jpeg = AssetFactory.from({ livePhotoVideoId: 'proven-motion' }).exif().build();
      mocks.duplicateRepository.getAll.mockResolvedValue([
        { duplicateId: 'group', assets: [getForDuplicate(jpeg), getForDuplicate(heic)] },
      ]);
      mocks.duplicateRepository.findMotionTransfers.mockResolvedValue(new Map([[heic.id, 'proven-motion']]));
      const [group] = await sut.getDuplicates(authStub.admin);
      expect(group.suggestedKeepAssetIds).toEqual([heic.id]);
      expect(group.reviewRequiredReasons).toBeUndefined();
      expect(group.assets.find(({ id }) => id === heic.id)?.livePhotoVideoId).toBeNull();
      expect(mocks.duplicateRepository.findMotionTransfers).toHaveBeenCalledExactlyOnceWith(authStub.admin.user.id, [
        { keeperId: heic.id, trashIds: [jpeg.id] },
      ]);
    });

    it('batches motion transfer lookups across all Live Photo groups on a page', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      const heic1 = AssetFactory.from({ originalFileName: 'one.HEIC' }).exif().build();
      const jpeg1 = AssetFactory.from({ livePhotoVideoId: 'motion-1' }).exif().build();
      const heic2 = AssetFactory.from({ originalFileName: 'two.HEIC' }).exif().build();
      const jpeg2 = AssetFactory.from({ livePhotoVideoId: 'motion-2' }).exif().build();
      mocks.duplicateRepository.getAll.mockResolvedValue([
        { duplicateId: 'group-1', assets: [getForDuplicate(jpeg1), getForDuplicate(heic1)] },
        { duplicateId: 'group-2', assets: [getForDuplicate(jpeg2), getForDuplicate(heic2)] },
      ]);
      mocks.duplicateRepository.findMotionTransfers.mockResolvedValue(
        new Map([
          [heic1.id, 'motion-1'],
          [heic2.id, 'motion-2'],
        ]),
      );
      const groups = await sut.getDuplicates(authStub.admin);
      expect(groups).toHaveLength(2);
      expect(groups.every((g) => g.reviewRequiredReasons === undefined)).toBe(true);
      expect(mocks.duplicateRepository.findMotionTransfers).toHaveBeenCalledExactlyOnceWith(authStub.admin.user.id, [
        { keeperId: heic1.id, trashIds: [jpeg1.id] },
        { keeperId: heic2.id, trashIds: [jpeg2.id] },
      ]);
      expect(mocks.duplicateRepository.findMotionTransfer).not.toHaveBeenCalled();
    });

    it('reads one page of groups, cleaning up groups of one only before the first page (FL-1795)', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      mocks.duplicateRepository.getAll.mockResolvedValue([]);

      await sut.getDuplicates(authStub.admin, { take: 250 });
      expect(mocks.duplicateRepository.cleanupSingletonGroups).toHaveBeenCalledTimes(1);
      expect(mocks.duplicateRepository.getAll).toHaveBeenLastCalledWith(authStub.admin.user.id, {}, { take: 250 });

      await sut.getDuplicates(authStub.admin, { take: 250, after: 'group-250' });
      expect(mocks.duplicateRepository.cleanupSingletonGroups).toHaveBeenCalledTimes(1);
      expect(mocks.duplicateRepository.getAll).toHaveBeenLastCalledWith(
        authStub.admin.user.id,
        {},
        { take: 250, after: 'group-250' },
      );
    });

    it('should hide private NSFW duplicate assets when requested', async () => {
      mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      mocks.duplicateRepository.getAll.mockResolvedValue([]);

      await sut.getDuplicates({ ...authStub.admin, hideNsfwAssets: true });

      expect(mocks.duplicateRepository.getAll).toHaveBeenCalledWith(authStub.admin.user.id, { excludeNsfw: true });
    });
    describe('FL-832 keep rules', () => {
      const ownerId = authStub.admin.user.id;
      const withRules = (keepRules: string[]) =>
        mocks.user.getMetadata.mockResolvedValue([
          { key: UserMetadataKey.Preferences, value: { duplicates: { keepRules } } },
        ] as never);

      beforeEach(() => {
        mocks.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
      });

      it('suggests by the owner rules and reads albums only when a rule needs them', async () => {
        const large = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 5000 }).build();
        const favorite = AssetFactory.from({ ownerId, isFavorite: true }).exif({ fileSizeInByte: 1000 }).build();
        mocks.duplicateRepository.getAll.mockResolvedValue([
          { duplicateId: 'group', assets: [getForDuplicate(large), getForDuplicate(favorite)] },
        ]);

        mocks.user.getMetadata.mockResolvedValue([]);
        await expect(sut.getDuplicates(authStub.admin)).resolves.toMatchObject([{ suggestedKeepAssetIds: [large.id] }]);

        withRules(['favorite']);
        await expect(sut.getDuplicates(authStub.admin)).resolves.toMatchObject([
          { suggestedKeepAssetIds: [favorite.id] },
        ]);
        expect(mocks.user.getMetadata).toHaveBeenCalledWith(ownerId);
        expect(mocks.album.getByAssetIds).not.toHaveBeenCalled();
      });

      it('reads album membership once for every group when inAlbum is a rule', async () => {
        const a1 = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 5000 }).build();
        const a2 = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 1000 }).build();
        const b1 = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 5000 }).build();
        const b2 = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 1000 }).build();
        mocks.duplicateRepository.getAll.mockResolvedValue([
          { duplicateId: 'a', assets: [getForDuplicate(a1), getForDuplicate(a2)] },
          { duplicateId: 'b', assets: [getForDuplicate(b1), getForDuplicate(b2)] },
        ]);
        mocks.album.getByAssetIds.mockResolvedValue(new Map([[a2.id, ['album-1']]]));
        withRules(['inAlbum']);

        const groups = await sut.getDuplicates(authStub.admin);

        expect(groups.map(({ suggestedKeepAssetIds }) => suggestedKeepAssetIds)).toEqual([[a2.id], [b1.id]]);
        expect(mocks.album.getByAssetIds).toHaveBeenCalledTimes(1);
        expect(mocks.album.getByAssetIds).toHaveBeenCalledWith(ownerId, [a1.id, a2.id, b1.id, b2.id]);
      });

      it('hasEdits uses the develop history already read for the review', async () => {
        const large = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 5000 }).build();
        const developed = AssetFactory.from({ ownerId }).exif({ fileSizeInByte: 1000 }).build();
        mocks.duplicateRepository.getAll.mockResolvedValue([
          { duplicateId: 'group', assets: [getForDuplicate(large), getForDuplicate(developed)] },
        ]);
        mocks.assetDevelop.getAssetIdsWithHistory.mockResolvedValue(new Set([developed.id]));
        withRules(['hasEdits']);

        await expect(sut.getDuplicates(authStub.admin)).resolves.toMatchObject([
          { suggestedKeepAssetIds: [developed.id] },
        ]);
        expect(mocks.assetDevelop.getAssetIdsWithHistory).toHaveBeenCalledTimes(1);
      });

      it('reads no preferences when there are no groups', async () => {
        mocks.duplicateRepository.getAll.mockResolvedValue([]);
        await expect(sut.getDuplicates(authStub.admin)).resolves.toEqual([]);
        expect(mocks.user.getMetadata).not.toHaveBeenCalled();
      });
    });
  }
  describe('Library care → Group near-duplicates for review (FL-69)', () => {
    beforeEach(() => {
      clearConfigCache();
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { enabled: true, duplicateDetection: { enabled: true } },
        libraryCare: { duplicateReview: false },
      });
    });

    it('queues no grouping while it is off', async () => {
      await expect(sut.handleQueueSearchDuplicates({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('groups nothing while it is off', async () => {
      await expect(sut.handleSearchDuplicates({ id: newUuid() })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.assetJob.getForSearchDuplicatesJob).not.toHaveBeenCalled();
    });
  });
  describe('handleQueueVideoFingerprints', () => {
    it('should queue videos without a fingerprint', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.selectionForVideoFingerprint.mockReturnValue({ selected: [asset] } as never);

      await expect(sut.handleQueueVideoFingerprints({})).resolves.toBe(JobStatus.Success);

      expect(mocks.assetJob.selectionForVideoFingerprint).toHaveBeenCalledWith(undefined);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetVideoFingerprint,
        mocks.assetJob.selectionForVideoFingerprint.mock.results[0].value,
      );
    });

    it('should skip when video comparison is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { duplicateDetection: { enhancedVideo: { enabled: false } } },
      });

      await expect(sut.handleQueueVideoFingerprints({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.assetJob.selectionForVideoFingerprint).not.toHaveBeenCalled();
    });
  });

  describe('retired video duplicate frame jobs', () => {
    it('should change nothing for jobs queued before the upgrade', async () => {
      await expect(sut.handleQueueGenerateVideoDuplicateFrames()).resolves.toBe(JobStatus.Skipped);
      await expect(sut.handleGenerateVideoDuplicateFrames()).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });
  describe('single-group resolution behavior', runSingleResolutionSpecs);
  function runSingleResolutionSpecs() {
    it('attaches a proven motion reference before trashing the JPEG and retains its original link', async () => {
      const keeper = AssetFactory.from({ originalFileName: 'capture.HEIC' }).build();
      const jpeg = AssetFactory.from({ livePhotoVideoId: 'proven-motion' }).build();
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [keeper, jpeg] as unknown as MapAsset[],
      });
      mocks.duplicateRepository.findMotionTransfer.mockResolvedValue('proven-motion');
      const [result] = await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [jpeg.id] }],
      });
      expect(result.success).toBe(true);
      expect(mocks.asset.update).toHaveBeenCalledWith({ id: keeper.id, livePhotoVideoId: 'proven-motion' });
      expect(mocks.asset.update.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.asset.updateAll.mock.invocationCallOrder[0],
      );
      expect(mocks.asset.updateAll).not.toHaveBeenCalledWith(
        [jpeg.id],
        expect.objectContaining({ livePhotoVideoId: null }),
      );
    });
    it('retains committed success and a durable receipt when sidecar work fails, while attempting disposal events', async () => {
      const keeper = AssetFactory.create();
      const disposable = AssetFactory.create();
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([disposable.id]));
      mocks.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [
          { ...keeper, tags: [] },
          { ...disposable, tags: [{ id: 'tag-1', value: 'Travel' }] },
        ] as unknown as MapAsset[],
      });
      mocks.job.queueAll.mockRejectedValue(new Error('queue unavailable'));
      const [result] = await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [disposable.id] }],
      });
      expect(result.success).toBe(true);
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetTrashAll', {
        assetIds: [disposable.id],
        userId: authStub.admin.user.id,
      });
      expect(mocks.job.removeJob).not.toHaveBeenCalled();
      const [, receipt] = mocks.job.queueInTransaction.mock.calls[0];
      expect(receipt).toMatchObject({
        name: JobName.DuplicateResolutionLifecycle,
        data: { sidecarIds: [keeper.id], trashIds: [disposable.id] },
      });
      mocks.job.queueAll.mockResolvedValue(undefined);
      await expect(sut.handleResolutionLifecycle(receipt.data as never)).resolves.toBe(JobStatus.Success);
    });

    it('keeps what the merge put in an album copy there, as part of the merge', async () => {
      const keeper = AssetFactory.create();
      const disposable = AssetFactory.create();
      const added = { albumId: 'album-1', assetId: keeper.id };
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1', 'album-2']));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [keeper, disposable] as unknown as MapAsset[],
      });
      mocks.album.getByAssetIds.mockResolvedValue(new Map([[disposable.id, ['album-1', 'album-2']]]));
      mocks.album.addAssetIdsToAlbums.mockResolvedValue([added]);
      await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [disposable.id] }],
      });
      // only the album that gained the item, and before the job is recorded in the same transaction
      expect(mocks.partnerOrigin.markOverridden.mock.calls[0]).toEqual(['album', ['album-1'], ['membership']]);
      expect(mocks.partnerOrigin.markOverridden.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.job.queueInTransaction.mock.invocationCallOrder[0],
      );
      expect(mocks.job.queueInTransaction.mock.calls[0][1]).toMatchObject({ data: { placed: [added] } });
    });

    it('passes on what the merge put in albums from the committed job', async () => {
      mocks.partnerOrigin.getSyncedSpaceIdsForAlbum.mockResolvedValue(['space']);
      mocks.partnerOrigin.getSyncedSpaceUserIds.mockResolvedValue(['member']);
      mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue([]);
      const effects = { id: 'job', userId: 'me', force: false, sidecarIds: [], lockedIds: [], trashIds: [] };
      await sut.handleResolutionLifecycle({ ...effects, placed: [{ albumId: 'album', assetId: 'keeper' }] });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.SharedSpaceCopyAsset,
          data: { spaceId: 'space', sourceAssetId: 'keeper', targetOwnerId: 'member' },
        },
      ]);
    });

    it.each([{ isEdited: true }, { livePhotoVideoId: 'unique-motion' }])(
      'refuses disposal of protected content %j before mutating anything',
      async (protectedFields) => {
        const keeper = AssetFactory.create();
        const disposable = AssetFactory.create(protectedFields);
        mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([disposable.id]));
        mocks.duplicateRepository.get.mockResolvedValue({
          duplicateId: 'group-1',
          assets: [keeper, disposable] as unknown as MapAsset[],
        });
        const result = await sut.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [disposable.id] }],
        });
        expect(result[0]).toMatchObject({
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: DUPLICATE_DISPOSAL_REFUSALS.protectedCopy,
        });
        expect(mocks.asset.updateAll).not.toHaveBeenCalled();
        expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
      },
    );

    it('skips a group whose only healthy copy would be trashed, and resolves the rest (FL-1660)', async () => {
      const damaged = AssetFactory.create();
      const healthy = AssetFactory.create();
      const keeper = AssetFactory.create();
      const disposable = AssetFactory.create();
      mocks.access.duplicate.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.access.asset.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.duplicateRepository.get.mockImplementation((id) =>
        Promise.resolve({
          duplicateId: id,
          assets: (id === 'group-1' ? [damaged, healthy] : [keeper, disposable]) as unknown as MapAsset[],
        }),
      );
      mocks.duplicateRepository.getDamagedIds.mockResolvedValue(new Set([damaged.id]));
      const results = await sut.resolve(authStub.admin, {
        groups: [
          { duplicateId: 'group-1', keepAssetIds: [damaged.id], trashAssetIds: [healthy.id] },
          { duplicateId: 'group-2', keepAssetIds: [keeper.id], trashAssetIds: [disposable.id] },
        ],
      });
      expect(results).toEqual([
        expect.objectContaining({
          id: 'group-1',
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: DUPLICATE_DISPOSAL_REFUSALS.damagedKeeper,
        }),
        { id: 'group-2', success: true },
      ]);
      expect(mocks.asset.updateAll).not.toHaveBeenCalledWith([healthy.id], expect.anything());
      expect(mocks.asset.updateAll).toHaveBeenCalledWith(
        [disposable.id],
        expect.objectContaining({ duplicateId: null }),
      );
    });

    it('trashes a damaged copy when a healthy one is kept (FL-1660)', async () => {
      const damaged = AssetFactory.create();
      const healthy = AssetFactory.create();
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [damaged, healthy] as unknown as MapAsset[],
      });
      mocks.duplicateRepository.getDamagedIds.mockResolvedValue(new Set([damaged.id]));
      const [result] = await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [healthy.id], trashAssetIds: [damaged.id] }],
      });
      expect(result.success).toBe(true);
    });

    it('records the one photo kept as the successor of the trashed copies’ iCloud items (FL-1958)', async () => {
      const keeper = AssetFactory.create();
      const disposable = AssetFactory.create();
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [keeper, disposable] as unknown as MapAsset[],
      });
      await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [disposable.id] }],
      });
      const trashed = mocks.asset.updateAll.mock.calls.find(([ids]) => ids[0] === disposable.id)![1];
      // the time it records is the copy's own `deletedAt`: a restore changes that, and so voids it
      expect(mocks.duplicateRepository.recordICloudSuccessor).toHaveBeenCalledWith(
        authStub.admin.user.id,
        keeper.id,
        [disposable.id],
        trashed.deletedAt,
      );
    });

    it('records no successor when more than one photo is kept (FL-1958)', async () => {
      const [first, second, disposable] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockImplementation((_owner, ids) => Promise.resolve(ids));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [first, second, disposable] as unknown as MapAsset[],
      });
      const [result] = await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [first.id, second.id], trashAssetIds: [disposable.id] }],
      });
      expect(result.success).toBe(true);
      expect(mocks.duplicateRepository.recordICloudSuccessor).not.toHaveBeenCalled();
    });

    it.each([AssetType.Image, AssetType.Video])('protects historical %s edits even after reset', async (type) => {
      const keeper = AssetFactory.create();
      const disposable = AssetFactory.create({ isEdited: false, type });
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([disposable.id]));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [keeper, disposable] as unknown as MapAsset[],
      });
      mocks.assetDevelop.getAssetIdsWithHistory.mockResolvedValue(new Set([disposable.id]));
      const result = await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [disposable.id] }],
      });
      expect(result[0]).toMatchObject({ success: false, error: BulkIdErrorReason.VALIDATION });
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });
    it('should resolve only visible duplicate assets when NSFW assets are hidden', async () => {
      const asset = AssetFactory.create();
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [asset as unknown as MapAsset],
      });

      await expect(
        sut.resolve(
          { ...authStub.admin, hideNsfwAssets: true },
          {
            groups: [{ duplicateId: 'group-1', keepAssetIds: [asset.id], trashAssetIds: [] }],
          },
        ),
      ).resolves.toEqual([{ id: 'group-1', success: true }]);

      expect(mocks.access.duplicate.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set(['group-1']),
        true,
      );
      expect(mocks.duplicateRepository.get).toHaveBeenCalledWith('group-1', { excludeNsfw: true });
    });
    it('combines tag values and EXIF updates into a single updateAllExif call when both are present', async () => {
      const asset1 = AssetFactory.from().exif({ rating: 5, description: 'Sunset' }).build();
      const asset2 = AssetFactory.from().exif({ rating: 3, description: 'Beach' }).build();

      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset2.id]));
      mocks.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [
          {
            ...asset1,
            tags: [
              {
                id: 'tag-1',
                value: 'Vacation',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                parentId: null,
                color: null,
              },
            ],
          },
          asset2,
        ] as any,
      });

      const result = await sut.resolve(authStub.admin, {
        groups: [{ duplicateId: 'group-1', keepAssetIds: [asset1.id], trashAssetIds: [asset2.id] }],
      });

      expect(result).toEqual([{ id: 'group-1', success: true }]);
      expect(mocks.asset.updateAllExif).toHaveBeenCalledExactlyOnceWith(
        [asset1.id],
        expect.objectContaining({
          rating: 5,
          description: 'Sunset\nBeach',
          tags: ['Vacation'],
        }),
      );
    });

    it.each([
      { latitudes: [-0, 0, NaN, Infinity], expected: 0 },
      { latitudes: [12, 12, NaN, -Infinity], expected: 12 },
      { latitudes: [12, 13, 12], expected: null },
      { latitudes: [NaN, Infinity], expected: null },
    ])('merges only unanimous finite coordinates: $latitudes', async ({ latitudes, expected }) => {
      const assets = latitudes.map((latitude) => AssetFactory.from().exif({ latitude, longitude: 21 }).build());
      const [keeper, ...removed] = assets;
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(removed.map(({ id }) => id)));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: assets as unknown as MapAsset[],
      });
      await expect(
        sut.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: removed.map(({ id }) => id) }],
        }),
      ).resolves.toEqual([{ id: 'group-1', success: true }]);
      const updates = mocks.asset.updateAllExif.mock.calls.map(([, update]) => update);
      if (expected === null) {
        expect(updates.every((update) => !('latitude' in update) && !('longitude' in update))).toBe(true);
      } else {
        expect(updates).toContainEqual(expect.objectContaining({ latitude: expected, longitude: 21 }));
        expect(updates.find((update) => 'latitude' in update)?.latitude).toBe(expected);
      }
    });

    it('merges trimmed description lines in first-seen order without duplicates', async () => {
      const keeper = AssetFactory.from().exif({ description: ' first \r\nsecond\n\n' }).build();
      const removed = AssetFactory.from().exif({ description: '\tsecond\n third \nfirst\n' }).build();
      mocks.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([removed.id]));
      mocks.duplicateRepository.get.mockResolvedValue({
        duplicateId: 'group-1',
        assets: [keeper as unknown as MapAsset, removed as unknown as MapAsset],
      });
      await expect(
        sut.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [removed.id] }],
        }),
      ).resolves.toEqual([{ id: 'group-1', success: true }]);
      expect(mocks.asset.updateAllExif).toHaveBeenCalledWith(
        [keeper.id],
        expect.objectContaining({ description: 'first\nsecond\nthird' }),
      );
    });
  }
  describe('duplicate detection handler (handleSearchDuplicates)', runSearchDuplicateSpecs);
  function runSearchDuplicateSpecs() {
    beforeEach(enableDuplicateSearchConfig);
    function enableDuplicateSearchConfig() {
      const cfg = { machineLearning: { enabled: true, duplicateDetection: { enabled: true } } };
      mocks.systemMetadata.get.mockResolvedValue(cfg);
    }
    it('does not publish duplicate groups after an index transition refusal', async () => {
      mocks.machineLearning.captureClipRead.mockResolvedValue({
        assertCurrent: () => Promise.resolve(),
        publish: () => Promise.reject(new Error('desktop_clip_index_changed')),
      });
      await expect(sut.handleSearchDuplicates({ id: 'asset' })).rejects.toThrow('desktop_clip_index_changed');
      expect(mocks.asset.update).not.toHaveBeenCalled();
    });
    it('does not merge the existing target group back into itself', async () => {
      const asset = { ...hasEmbedding, duplicateId: 'existing-group' };
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue(asset);
      mocks.duplicateRepository.search.mockResolvedValue([
        { assetId: 'same-group', distance: 0.01, duplicateId: 'existing-group' },
        { assetId: 'other-group-a', distance: 0.01, duplicateId: 'other-group' },
        { assetId: 'ungrouped', distance: 0.01, duplicateId: null },
        { assetId: 'other-group-b', distance: 0.01, duplicateId: 'other-group' },
      ]);
      mocks.duplicateRepository.merge.mockResolvedValue();
      await expect(sut.handleSearchDuplicates({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.duplicateRepository.merge).toHaveBeenCalledWith({
        targetId: 'existing-group',
        sourceIds: ['other-group'],
        assetIds: ['other-group-a', 'ungrouped', 'other-group-b', asset.id],
      });
    });

    it('keeps existing members out of source groups when every match already belongs to the target', async () => {
      const asset = { ...hasEmbedding, duplicateId: 'existing-group' };
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue(asset);
      mocks.duplicateRepository.search.mockResolvedValue([
        { assetId: 'same-group', distance: 0.01, duplicateId: 'existing-group' },
      ]);
      mocks.duplicateRepository.merge.mockResolvedValue();
      await expect(sut.handleSearchDuplicates({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.duplicateRepository.merge).toHaveBeenCalledWith({
        targetId: 'existing-group',
        sourceIds: [],
        assetIds: [asset.id],
      });
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: asset.id,
        duplicatesDetectedAt: expect.any(Date),
      });
    });

    it('should skip an asset in the trash', async () => {
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue({ ...hasEmbedding, deletedAt: new Date() });

      await expect(sut.handleSearchDuplicates({ id: hasEmbedding.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.duplicateRepository.search).not.toHaveBeenCalled();
      expect(mocks.duplicateRepository.merge).not.toHaveBeenCalled();
    });

    it('should fingerprint the video first and defer grouping when it has none', async () => {
      const video = { ...hasEmbedding, type: AssetType.Video };
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue(video);
      mocks.duplicateRepository.search.mockResolvedValue([{ assetId: 'asset-2', distance: 0.01, duplicateId: null }]);
      mocks.duplicateRepository.getVideoFingerprints.mockResolvedValue([]);

      await expect(sut.handleSearchDuplicates({ id: video.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.AssetVideoFingerprint, data: { id: video.id } });
      expect(mocks.duplicateRepository.searchVideoFingerprints).not.toHaveBeenCalled();
      expect(mocks.duplicateRepository.merge).not.toHaveBeenCalled();
      // its group and detection time stay until the fingerprint exists
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
    });

    it('should fingerprint candidates that have none and not group them yet', async () => {
      const video = { ...hasEmbedding, type: AssetType.Video };
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue(video);
      mocks.duplicateRepository.search.mockResolvedValue([{ assetId: 'asset-2', distance: 0.01, duplicateId: null }]);
      mocks.duplicateRepository.getVideoFingerprints.mockImplementation((ids) =>
        Promise.resolve(ids.includes(video.id) ? [{ assetId: video.id, ...timeline(1) }] : []),
      );
      mocks.duplicateRepository.searchVideoFingerprints.mockResolvedValue([]);

      await expect(sut.handleSearchDuplicates({ id: video.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetVideoFingerprint, data: { id: 'asset-2' } },
      ]);
      expect(mocks.duplicateRepository.merge).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
    });

    it('should not group videos whose timelines do not line up', async () => {
      const video = { ...hasEmbedding, type: AssetType.Video };
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue(video);
      mocks.duplicateRepository.search.mockResolvedValue([{ assetId: 'asset-2', distance: 0.01, duplicateId: null }]);
      mocks.duplicateRepository.getVideoFingerprints.mockImplementation((ids) =>
        Promise.resolve(
          ids.includes(video.id) ? [{ assetId: video.id, ...timeline(1) }] : [{ assetId: 'asset-2', ...timeline(2) }],
        ),
      );
      mocks.duplicateRepository.searchVideoFingerprints.mockResolvedValue([]);

      await expect(sut.handleSearchDuplicates({ id: video.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.duplicateRepository.merge).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: video.id,
        duplicatesDetectedAt: expect.any(Date),
      });
    });

    it('should group a copy found by its middle frames when the preview does not match', async () => {
      const video = { ...hasEmbedding, type: AssetType.Video };
      mocks.assetJob.getForSearchDuplicatesJob.mockResolvedValue(video);
      mocks.duplicateRepository.search.mockResolvedValue([]);
      mocks.duplicateRepository.getVideoFingerprints.mockImplementation((ids) =>
        Promise.resolve(
          ids.includes(video.id) ? [{ assetId: video.id, ...timeline(1) }] : [{ assetId: 'asset-2', ...timeline(1) }],
        ),
      );
      mocks.duplicateRepository.searchVideoFingerprints.mockResolvedValue([
        { assetId: 'asset-2', distance: 0, duplicateId: null },
      ]);
      mocks.duplicateRepository.merge.mockResolvedValue();

      await expect(sut.handleSearchDuplicates({ id: video.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.duplicateRepository.searchVideoFingerprints).toHaveBeenCalledWith({
        assetId: video.id,
        hashes: expect.any(Array),
        maxBits: 8,
        userIds: [video.ownerId],
      });
      expect(mocks.duplicateRepository.merge).toHaveBeenCalledWith({
        assetIds: ['asset-2', video.id],
        targetId: expect.any(String),
        sourceIds: [],
      });
    });
  }
  describe('look-alike estimate and comparing again (FL-520)', () => {
    it('estimates the groups each choice makes and how long comparing again takes, from a sample', async () => {
      mocks.duplicateRepository.sampleNearestDistances.mockResolvedValue([0.002, 0.008, 0.02, 0.05, Infinity]);
      mocks.duplicateRepository.countComparable.mockResolvedValue({ comparable: 1000, groups: 10, grouped: 30 });

      const estimate = await sut.estimateLookAlikes({ maxDistances: [0.004, 0.01, 0.03] });

      // 1, 2 and 3 of 5 sampled photos have a look-alike; groups so far hold three photos each.
      expect(estimate).toEqual(
        expect.objectContaining({
          comparable: 1000,
          groups: 10,
          sampled: 5,
          choices: [
            { maxDistance: 0.004, groups: 67 },
            { maxDistance: 0.01, groups: 133 },
            { maxDistance: 0.03, groups: 200 },
          ],
        }),
      );
      expect(estimate.seconds).toBeGreaterThanOrEqual(0);
    });

    it('says nothing is grouped when nothing can be compared', async () => {
      mocks.duplicateRepository.sampleNearestDistances.mockResolvedValue([]);
      mocks.duplicateRepository.countComparable.mockResolvedValue({ comparable: 0, groups: 0, grouped: 0 });

      await expect(sut.estimateLookAlikes({ maxDistances: [0.01] })).resolves.toEqual({
        comparable: 0,
        groups: 0,
        sampled: 0,
        seconds: 0,
        choices: [{ maxDistance: 0.01, groups: 0 }],
      });
    });

    it('compares every photo again now, or leaves the request for the overnight run', async () => {
      await sut.recompare({ when: 'now' });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDetectDuplicatesQueueAll,
        data: { force: true },
      });

      mocks.job.queue.mockClear();
      await sut.recompare({ when: 'tonight' });
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.DuplicateRecompare, {
        requestedAt: expect.any(String),
      });
    });
  });
  registerDuplicateGroup('duplicate listing core behavior', buildDuplicateListingCases(ctx));
  registerDuplicateGroup('queueing duplicate search jobs', buildDuplicateQueueCases(ctx), enableDuplicateQueueMocks);
  registerDuplicateGroup('dismissing duplicate groups', buildDuplicateDeleteCases(ctx));
  registerDuplicateGroup('resolving duplicate groups', buildDuplicateResolveCases(ctx));
  registerDuplicateGroup(
    'searching duplicates core behavior',
    buildDuplicateSearchCases(ctx),
    enableDuplicateQueueMocks,
  );
  function enableDuplicateQueueMocks() {
    mocks.systemMetadata.get.mockResolvedValue({
      machineLearning: { enabled: true, duplicateDetection: { enabled: true } },
    });
  }
}

type DuplicateCtx = () => { service: InstanceType<typeof DuplicateService>; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];

function buildEmbeddingFixture() {
  return {
    id: 'asset-1',
    ownerId: 'user-id',
    type: AssetType.Image,
    visibility: AssetVisibility.Timeline,
    embedding: '[1, 2, 3, 4]',
    duplicateId: null,
    stackId: null,
    deletedAt: null,
  };
}

function buildDupeFixture(base: ReturnType<typeof buildEmbeddingFixture>) {
  return {
    ...base,
    id: 'asset-2',
    duplicateId: 'duplicate-id',
  };
}

function registerDuplicateGroup(title: string, entries: SpecEntry[], setup?: () => void) {
  describe(title, registerEntries);
  function registerEntries() {
    if (setup) {
      beforeEach(setup);
    }
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}

function buildDuplicateListingCases(ctx: DuplicateCtx): SpecEntry[] {
  return [
    [
      'constructs cleanly',
      () => {
        expect(ctx().service).toBeDefined();
      },
    ],
    [
      'loads duplicate groups and proposes a keeper asset',
      async () => {
        const { service, deps } = ctx();
        const sample = AssetFactory.from().exif().build();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['duplicate-id']));
        deps.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
        deps.duplicateRepository.getAll.mockResolvedValue([
          { duplicateId: 'duplicate-id', assets: [getForDuplicate(sample), getForDuplicate(sample)] },
        ]);
        await expect(service.getDuplicates(authStub.admin)).resolves.toEqual([
          {
            duplicateId: 'duplicate-id',
            assets: [expect.objectContaining({ id: sample.id }), expect.objectContaining({ id: sample.id })],
            suggestedKeepAssetIds: [sample.id],
          },
        ]);
      },
    ],
    [
      'prefers the larger file when proposing suggestedKeepAssetIds',
      async () => {
        const { service, deps } = ctx();
        const smaller = AssetFactory.from().exif({ fileSizeInByte: 1000 }).build();
        const larger = AssetFactory.from().exif({ fileSizeInByte: 5000 }).build();
        deps.duplicateRepository.cleanupSingletonGroups.mockResolvedValue();
        deps.duplicateRepository.getAll.mockResolvedValue([
          { duplicateId: 'dup-size', assets: [getForDuplicate(smaller), getForDuplicate(larger)] },
        ]);
        const [group] = await service.getDuplicates(authStub.admin);
        expect(group.suggestedKeepAssetIds).toEqual([larger.id]);
      },
    ],
  ];
}

function buildDuplicateQueueCases(ctx: DuplicateCtx): SpecEntry[] {
  const disabledCombos = [
    { label: 'machine learning', mlEnabled: false, dupEnabled: true },
    { label: 'duplicate detection', mlEnabled: true, dupEnabled: false },
  ];
  const forceModes = [
    { label: 'only unexamined assets', input: {}, expectedForce: undefined },
    { label: 'all assets when forced', input: { force: true }, expectedForce: true },
  ];
  return [
    ...disabledCombos.map(({ label, mlEnabled, dupEnabled }): SpecEntry => [
      `skips queueing when ${label} is disabled`,
      async () => {
        const { service, deps } = ctx();
        deps.systemMetadata.get.mockResolvedValue({
          machineLearning: { enabled: mlEnabled, duplicateDetection: { enabled: dupEnabled } },
        });
        await expect(service.handleQueueSearchDuplicates({})).resolves.toBe(JobStatus.Skipped);
        expect(deps.job.queue).not.toHaveBeenCalled();
        expect(deps.job.queueAll).not.toHaveBeenCalled();
        expect(deps.systemMetadata.get).toHaveBeenCalled();
      },
    ]),
    ...forceModes.map(({ label, input, expectedForce }): SpecEntry => [
      `queues ${label} via selection`,
      async () => {
        const { service, deps } = ctx();
        const sample = AssetFactory.create();
        const selection = { selected: [sample] } as never;
        deps.assetJob.selectionForSearchDuplicates.mockReturnValue(selection);
        await service.handleQueueSearchDuplicates(input);
        expect(deps.assetJob.selectionForSearchDuplicates).toHaveBeenCalledWith(expectedForce);
        expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.AssetDetectDuplicates, selection);
      },
    ]),
  ];
}

function buildDuplicateDeleteCases(ctx: DuplicateCtx): SpecEntry[] {
  return [
    [
      'rejects deleting an unauthorized or missing group id',
      async () => {
        const { service, deps } = ctx();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set());
        await expect(service.delete(authStub.admin, 'group-1')).rejects.toThrow(BadRequestException);
        expect(deps.duplicateRepository.delete).not.toHaveBeenCalled();
      },
    ],
    [
      'removes a single owned duplicate group',
      async () => {
        const { service, deps } = ctx();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.duplicateRepository.delete.mockResolvedValue();
        await expect(service.delete(authStub.admin, 'group-1')).resolves.toBeUndefined();
        expect(deps.duplicateRepository.delete).toHaveBeenCalledWith(authStub.admin.user.id, 'group-1');
      },
    ],
    [
      'rejects batch dismissal when any group id fails ownership checks',
      async () => {
        const { service, deps } = ctx();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        await expect(service.deleteAll(authStub.admin, { ids: ['group-1', 'group-2'] })).rejects.toThrow(
          BadRequestException,
        );
        expect(deps.duplicateRepository.deleteAll).not.toHaveBeenCalled();
      },
    ],
    [
      'dismisses every authorized group in a batch',
      async () => {
        const { service, deps } = ctx();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1', 'group-2']));
        deps.duplicateRepository.deleteAll.mockResolvedValue();
        await expect(service.deleteAll(authStub.admin, { ids: ['group-1', 'group-2'] })).resolves.toBeUndefined();
        expect(deps.duplicateRepository.deleteAll).toHaveBeenCalledWith(authStub.admin.user.id, ['group-1', 'group-2']);
      },
    ],
  ];
}

function buildDuplicateResolveCases(ctx: DuplicateCtx): SpecEntry[] {
  const nonMemberCases = [
    {
      label: 'keepAssetIds includes a non-member ID',
      buildArgs: (id: string) => ({ keepAssetIds: ['asset-999', id], trashAssetIds: [] }),
    },
    {
      label: 'trashAssetIds includes a non-member ID',
      buildArgs: (id: string) => ({ keepAssetIds: [id], trashAssetIds: ['asset-999'] }),
    },
  ];
  const partitionCases = [
    {
      label: 'omits a group member from both lists',
      memberCount: 3,
      partition: (ids: string[]) => ({ keepAssetIds: [ids[0]], trashAssetIds: [ids[1]] }),
    },
    {
      label: 'trashes only part of a group with no keepers specified',
      memberCount: 2,
      partition: (ids: string[]) => ({ keepAssetIds: [], trashAssetIds: [ids[0]] }),
    },
  ];
  return [
    [
      'returns per-group outcomes when one group is missing and another succeeds',
      async () => {
        const { service, deps } = ctx();
        const kept = AssetFactory.create();
        deps.access.duplicate.checkOwnerAccess.mockImplementation((_owner, ids) =>
          Promise.resolve(new Set([...ids].filter((id) => ['group-1', 'group-2'].includes(id)))),
        );
        deps.duplicateRepository.get.mockResolvedValueOnce(undefined);
        deps.duplicateRepository.get.mockResolvedValueOnce({
          duplicateId: 'group-2',
          assets: [kept as unknown as MapAsset],
        });
        const outcomes = await service.resolve(authStub.admin, {
          groups: [
            { duplicateId: 'group-1', keepAssetIds: [], trashAssetIds: [] },
            { duplicateId: 'group-2', keepAssetIds: [kept.id], trashAssetIds: [] },
          ],
        });
        expect(outcomes).toEqual([
          { id: 'group-1', success: false, error: BulkIdErrorReason.NOT_FOUND },
          { id: 'group-2', success: true },
        ]);
      },
    ],
    [
      'maps unexpected repository failures to BulkIdErrorReason.UNKNOWN',
      async () => {
        const { service, deps } = ctx();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.duplicateRepository.get.mockRejectedValue(new Error('Database error'));
        await expect(
          service.resolve(authStub.admin, {
            groups: [{ duplicateId: 'group-1', keepAssetIds: [], trashAssetIds: [] }],
          }),
        ).resolves.toEqual([{ id: 'group-1', success: false, error: BulkIdErrorReason.UNKNOWN }]);
      },
    ],
    [
      'reports NOT_FOUND when the target duplicate group does not exist',
      async () => {
        const { service, deps } = ctx();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['missing-id']));
        deps.duplicateRepository.get.mockResolvedValue(undefined);
        const outcomes = await service.resolve(authStub.admin, {
          groups: [{ duplicateId: 'missing-id', keepAssetIds: [], trashAssetIds: [] }],
        });
        expect(outcomes).toEqual([{ id: 'missing-id', success: false, error: BulkIdErrorReason.NOT_FOUND }]);
      },
    ],
    ...nonMemberCases.map(({ label, buildArgs }): SpecEntry => [
      `rejects resolution when ${label} (nsfwOptions)`,
      async () => {
        const { service, deps } = ctx();
        const member = AssetFactory.create();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.duplicateRepository.get.mockResolvedValue({
          duplicateId: 'group-1',
          assets: [member as unknown as MapAsset],
        });
        const [outcome] = await service.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', ...buildArgs(member.id) }],
        });
        expect(outcome.success).toBe(false);
        expect(outcome.errorMessage).toMatch(/not part of this duplicate group/);
      },
    ]),
    [
      'rejects overlapping keepAssetIds and trashAssetIds',
      async () => {
        const { service, deps } = ctx();
        const first = AssetFactory.create();
        const second = AssetFactory.create();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.duplicateRepository.get.mockResolvedValue({
          duplicateId: 'group-1',
          assets: [first as unknown as MapAsset, second as unknown as MapAsset],
        });
        const [outcome] = await service.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', keepAssetIds: [first.id], trashAssetIds: [first.id] }],
        });
        expect(outcome.success).toBe(false);
        expect(outcome.errorMessage).toContain('An asset cannot be in both keepAssetIds and trashAssetIds');
      },
    ],
    ...partitionCases.map(({ label, memberCount, partition }): SpecEntry => [
      `rejects resolution when input ${label}`,
      async () => {
        const { service, deps } = ctx();
        const members = Array.from({ length: memberCount }, () => AssetFactory.create());
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.duplicateRepository.get.mockResolvedValue({
          duplicateId: 'group-1',
          assets: members as unknown as MapAsset[],
        });
        const [outcome] = await service.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', ...partition(members.map((item) => item.id)) }],
        });
        expect(outcome.success).toBe(false);
        expect(outcome.errorMessage).toContain('Every asset must be in either keepAssetIds or trashAssetIds');
      },
    ]),
    [
      'propagates merged tags to tag_asset, asset_exif.tags, and schedules SidecarWrite',
      async () => {
        const { service, deps } = ctx();
        const keeper = AssetFactory.create();
        const trashed = AssetFactory.create();
        const makeTag = (id: string, value: string) => ({
          id,
          value,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          parentId: null,
          color: null,
        });
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([trashed.id]));
        deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1', 'tag-2']));
        deps.duplicateRepository.get.mockResolvedValue({
          duplicateId: 'group-1',
          assets: [
            { ...keeper, tags: [makeTag('tag-1', 'Work')] },
            { ...trashed, tags: [makeTag('tag-2', 'Travel')] },
          ] as unknown as MapAsset[],
        });
        const [outcome] = await service.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', keepAssetIds: [keeper.id], trashAssetIds: [trashed.id] }],
        });
        expect(outcome.success).toBe(true);
        expect(deps.tag.replaceAssetTags).toHaveBeenCalledWith(keeper.id, ['tag-1', 'tag-2']);
        expect(deps.asset.updateAllExif).toHaveBeenCalledWith([keeper.id], { tags: ['Work', 'Travel'] });
        expect(deps.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SidecarWrite, data: { id: keeper.id } }]);
      },
    ],
    [
      'clears duplicateId without merging metadata when multiple keepers are retained',
      async () => {
        const { service, deps } = ctx();
        const first = AssetFactory.create({ isFavorite: true });
        const second = AssetFactory.create();
        deps.access.duplicate.checkOwnerAccess.mockResolvedValue(new Set(['group-1']));
        deps.duplicateRepository.get.mockResolvedValue({
          duplicateId: 'group-1',
          assets: [first as unknown as MapAsset, second as unknown as MapAsset],
        });
        const [outcome] = await service.resolve(authStub.admin, {
          groups: [{ duplicateId: 'group-1', keepAssetIds: [first.id, second.id], trashAssetIds: [] }],
        });
        expect(outcome.success).toBe(true);
        expect(deps.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
        expect(deps.tag.replaceAssetTags).not.toHaveBeenCalled();
        expect(deps.asset.updateAllExif).not.toHaveBeenCalled();
        expect(deps.asset.updateAll).toHaveBeenCalledWith([first.id, second.id], { duplicateId: null });
      },
    ],
  ];
}

function buildDuplicateSearchCases(ctx: DuplicateCtx): SpecEntry[] {
  const disabledCombos = [
    { label: 'machine learning', mlEnabled: false, dupEnabled: true },
    { label: 'duplicate detection', mlEnabled: true, dupEnabled: false },
  ];
  return [
    ...disabledCombos.map(({ label, mlEnabled, dupEnabled }): SpecEntry => [
      `skips asset search when ${label} is disabled`,
      async () => {
        const { service, deps } = ctx();
        deps.systemMetadata.get.mockResolvedValue({
          machineLearning: { enabled: mlEnabled, duplicateDetection: { enabled: dupEnabled } },
        });
        await expect(service.handleSearchDuplicates({ id: newUuid() })).resolves.toBe(JobStatus.Skipped);
        expect(deps.assetJob.getForSearchDuplicatesJob).not.toHaveBeenCalled();
      },
    ]),
    [
      'fails and logs when the asset record cannot be loaded',
      async () => {
        const { service, deps } = ctx();
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue(undefined);
        const missing = AssetFactory.create();
        await expect(service.handleSearchDuplicates({ id: missing.id })).resolves.toBe(JobStatus.Failed);
        expect(deps.logger.error).toHaveBeenCalledWith(`Asset ${missing.id} not found`);
      },
    ],
    [
      'skips assets that belong to a stack',
      async () => {
        const { service, deps } = ctx();
        const stacked = AssetFactory.from().stack().build();
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue({ ...hasEmbedding, stackId: stacked.stackId });
        await expect(service.handleSearchDuplicates({ id: stacked.id })).resolves.toBe(JobStatus.Skipped);
        expect(deps.logger.debug).toHaveBeenCalledWith(`Asset ${stacked.id} is part of a stack, skipping`);
      },
    ],
    [
      'skips hidden assets outside timeline visibility',
      async () => {
        const { service, deps } = ctx();
        const hidden = AssetFactory.create({ visibility: AssetVisibility.Hidden });
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue({ ...hasEmbedding, ...hidden });
        await expect(service.handleSearchDuplicates({ id: hidden.id })).resolves.toBe(JobStatus.Skipped);
        expect(deps.logger.debug).toHaveBeenCalledWith(`Asset ${hidden.id} is not visible, skipping`);
      },
    ],
    [
      'fails when the asset has no computed CLIP embedding',
      async () => {
        const { service, deps } = ctx();
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue({ ...hasEmbedding, embedding: null });
        const target = AssetFactory.create();
        await expect(service.handleSearchDuplicates({ id: target.id })).resolves.toBe(JobStatus.Failed);
        expect(deps.logger.debug).toHaveBeenCalledWith(`Asset ${target.id} is missing embedding`);
      },
    ],
    [
      'merges newly matched assets into a generated duplicate group and records job status',
      async () => {
        const { service, deps } = ctx();
        const match = AssetFactory.create();
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue(hasEmbedding);
        deps.duplicateRepository.search.mockResolvedValue([{ assetId: match.id, distance: 0.01, duplicateId: null }]);
        deps.duplicateRepository.merge.mockResolvedValue();
        const groupedIds = [match.id, hasEmbedding.id];
        await expect(service.handleSearchDuplicates({ id: hasEmbedding.id })).resolves.toBe(JobStatus.Success);
        expect(deps.duplicateRepository.search).toHaveBeenCalledWith({
          assetId: hasEmbedding.id,
          embedding: hasEmbedding.embedding,
          maxDistance: 0.01,
          type: hasEmbedding.type,
          userIds: [hasEmbedding.ownerId],
        });
        expect(deps.duplicateRepository.merge).toHaveBeenCalledWith({
          assetIds: groupedIds,
          targetId: expect.any(String),
          sourceIds: [],
        });
        expect(deps.asset.upsertJobStatus).toHaveBeenCalledWith(
          ...groupedIds.map((assetId) => ({ assetId, duplicatesDetectedAt: expect.any(Date) })),
        );
      },
    ],
    [
      'adopts an existing duplicateId from matched candidates when merging',
      async () => {
        const { service, deps } = ctx();
        const existingGroupId = hasDupe.duplicateId;
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue(hasEmbedding);
        deps.duplicateRepository.search.mockResolvedValue([
          { assetId: hasDupe.id, distance: 0.01, duplicateId: existingGroupId },
        ]);
        deps.duplicateRepository.merge.mockResolvedValue();
        await expect(service.handleSearchDuplicates({ id: hasEmbedding.id })).resolves.toBe(JobStatus.Success);
        expect(deps.duplicateRepository.search).toHaveBeenCalledWith({
          assetId: hasEmbedding.id,
          embedding: hasEmbedding.embedding,
          maxDistance: 0.01,
          type: hasEmbedding.type,
          userIds: [hasEmbedding.ownerId],
        });
        expect(deps.duplicateRepository.merge).toHaveBeenCalledWith({
          assetIds: [hasEmbedding.id],
          targetId: existingGroupId,
          sourceIds: [],
        });
        expect(deps.asset.upsertJobStatus).toHaveBeenCalledWith({
          assetId: hasEmbedding.id,
          duplicatesDetectedAt: expect.any(Date),
        });
      },
    ],
    [
      'clears a stale duplicateId when search finds no remaining matches',
      async () => {
        const { service, deps } = ctx();
        deps.assetJob.getForSearchDuplicatesJob.mockResolvedValue(hasDupe);
        deps.duplicateRepository.search.mockResolvedValue([]);
        await expect(service.handleSearchDuplicates({ id: hasDupe.id })).resolves.toBe(JobStatus.Success);
        expect(deps.asset.update).toHaveBeenCalledWith({ id: hasDupe.id, duplicateId: null });
        expect(deps.asset.upsertJobStatus).toHaveBeenCalledWith({
          assetId: hasDupe.id,
          duplicatesDetectedAt: expect.any(Date),
        });
      },
    ],
  ];
}
