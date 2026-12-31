import type { DuplicateDecision, DuplicateKeeperState } from 'src/repositories/duplicate-decision.repository.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  DuplicateDecisionKind,
  DuplicateGroupBlock,
  DuplicateGroupKind,
  MediaOperationBulkAction,
  MediaOperationItemStatus,
} from 'src/enum.js';
import { DuplicateDecisionReason, DuplicateDecisionService } from 'src/services/duplicate-decision.service.js';
import { LOCKED_NOTE_MESSAGE } from 'src/services/duplicate.service.js';
import { DUPLICATE_DISPOSAL_REFUSALS } from 'src/utils/duplicate-review.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { newUuid, newUuidV7 } from 'test/small.factory.js';

const owner = authStub.user1;
const ownerId = owner.user.id;
const elevated = { ...owner, session: { id: 'session', hasElevatedPermission: true } } as typeof owner;

const keeperState = (overrides: Partial<DuplicateKeeperState> = {}): DuplicateKeeperState => ({
  isFavorite: false,
  visibility: AssetVisibility.Timeline,
  rating: null,
  description: '',
  latitude: null,
  longitude: null,
  albumIds: [],
  tagIds: [],
  ...overrides,
});

const asset = (id: string, time = '2026-09-06T16:24:12.000Z', type = AssetType.Image) => ({
  id,
  type,
  localDateTime: time,
  originalFileName: `${id}.jpg`,
  exifInfo: { dateTimeOriginal: time, fileSizeInByte: 1000 },
});

describe(DuplicateDecisionService.name, () => {
  let warn: ReturnType<typeof vi.fn>;
  let sut: DuplicateDecisionService;
  let repository: Record<string, any>;
  let access: Record<string, any>;
  let duplicates: { getDuplicates: any; resolve: any; delete: any; getKeepRulesKey: any; getReviewGroupMembers: any };
  let assets: { updateAll: any; notifyVisibilityChanged: any };
  let albums: { removeAssets: any };
  let tags: { removeAssets: any };
  let stacks: { create: any; delete: any };
  let trash: { restoreAssets: any };
  let logger: { setContext: any; warn: any; log: any };

  const operationId = newUuidV7();
  const duplicateId = newUuid();
  const [keeper, copy, other] = [newUuid(), newUuid(), newUuid()];
  const members = [keeper, copy, other];

  const group = (overrides = {}) => ({
    duplicateId,
    decision: DuplicateDecisionKind.Keepers,
    memberIds: members,
    keepAssetIds: [keeper],
    ...overrides,
  });

  const recorded = (overrides: Partial<DuplicateDecision> = {}): DuplicateDecision =>
    ({
      id: newUuidV7(),
      ownerId,
      duplicateId,
      operationId,
      decision: DuplicateDecisionKind.Keepers,
      memberIds: members,
      keepAssetIds: [keeper],
      trashAssetIds: [copy, other],
      stackId: null,
      state: {},
      createdAt: new Date('2026-09-23T10:00:00.000Z'),
      appliedAt: null,
      undoOperationId: null,
      undoneAt: null,
      ...overrides,
    }) as DuplicateDecision;

  const groupMembers = (ids: string[], ownerOf: (id: string) => string = () => ownerId) =>
    ids.map((id) => ({ id, duplicateId, ownerId: ownerOf(id) }));

  const grantAll = () =>
    access.asset.checkOwnerAccess.mockImplementation((_userId: string, ids: Set<string>) => Promise.resolve(ids));

  beforeEach(() => {
    repository = {
      getGroupMembers: vi.fn().mockResolvedValue(groupMembers(members)),
      getOwnerNames: vi.fn().mockResolvedValue([]),
      getAlbumNames: vi.fn().mockResolvedValue([]),
      getAssetStates: vi.fn().mockResolvedValue([]),
      getKeeperStates: vi.fn().mockResolvedValue(new Map([[keeper, keeperState()]])),
      restoreKeeperMotion: vi.fn().mockResolvedValue(true),
      getLockedIds: vi.fn().mockResolvedValue(new Set()),
      getStackAssetIds: vi.fn().mockResolvedValue([]),
      relink: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      getOperation: vi.fn().mockResolvedValue(undefined),
      adopt: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      create: vi.fn().mockImplementation((values: Partial<DuplicateDecision>) => Promise.resolve(recorded(values))),
      getUnfinished: vi.fn().mockResolvedValue(undefined),
      getForOperation: vi.fn().mockResolvedValue(undefined),
      getById: vi.fn(),
      updateState: vi.fn().mockResolvedValue(undefined),
      markApplied: vi.fn().mockResolvedValue(undefined),
      beginUndo: vi.fn().mockResolvedValue(true),
      markUndone: vi.fn().mockResolvedValue(undefined),
      listRecent: vi.fn().mockResolvedValue([]),
      getAutomaticOperationIds: vi.fn().mockResolvedValue(new Set()),
      listActiveOperations: vi.fn().mockResolvedValue([]),
      getReviewSummaries: vi.fn().mockResolvedValue([]),
      saveReviewSummaries: vi.fn().mockResolvedValue(undefined),
      deleteReviewSummariesExcept: vi.fn().mockResolvedValue(undefined),
    };
    access = { asset: { checkOwnerAccess: vi.fn().mockResolvedValue(new Set()) } };
    duplicates = {
      getDuplicates: vi.fn().mockResolvedValue([]),
      resolve: vi.fn().mockResolvedValue([{ id: duplicateId, success: true }]),
      delete: vi.fn().mockResolvedValue(undefined),
      getKeepRulesKey: vi.fn().mockResolvedValue('[]'),
      getReviewGroupMembers: vi.fn().mockResolvedValue([]),
    };
    assets = {
      updateAll: vi.fn().mockResolvedValue(undefined),
      notifyVisibilityChanged: vi.fn().mockResolvedValue(undefined),
    };
    albums = { removeAssets: vi.fn().mockResolvedValue([]) };
    tags = { removeAssets: vi.fn().mockResolvedValue([]) };
    stacks = { create: vi.fn().mockResolvedValue({ id: 'stack-1' }), delete: vi.fn().mockResolvedValue(undefined) };
    trash = { restoreAssets: vi.fn().mockResolvedValue({ count: 0 }) };

    warn = vi.fn();
    logger = { setContext: vi.fn(), warn, log: vi.fn() };

    sut = new DuplicateDecisionService(
      logger as never,
      repository as never,
      access as never,
      duplicates as never,
      assets as never,
      albums as never,
      tags as never,
      stacks as never,
      trash as never,
    );
  });

  describe('getReviewSummary (FL-1907)', () => {
    const [second, secondKeeper, secondCopy] = [newUuid(), newUuid(), newUuid()];
    const copies = { duplicateId, assets: members.map((id) => asset(id)), suggestedKeepAssetIds: [keeper] };
    const burst = {
      duplicateId: second,
      assets: [asset(secondKeeper, '2026-09-06T16:24:12.000Z'), asset(secondCopy, '2026-09-06T16:24:13.000Z')],
      suggestedKeepAssetIds: [],
    };

    beforeEach(() => {
      duplicates.getReviewGroupMembers.mockResolvedValue([
        { duplicateId, assetIds: members },
        { duplicateId: second, assetIds: [secondKeeper, secondCopy] },
      ]);
      repository.getGroupMembers.mockResolvedValue([
        ...groupMembers(members),
        ...[secondKeeper, secondCopy].map((id) => ({ id, duplicateId: second, ownerId })),
      ]);
    });

    it('counts each lane and the best-copy totals, building only the groups it has no figures for', async () => {
      duplicates.getDuplicates.mockResolvedValue([copies, burst]);

      await expect(sut.getReviewSummary(owner)).resolves.toEqual({
        same: { groups: 1, editable: 1 },
        alike: { groups: 1, editable: 1 },
        bestGroups: 1,
        bestCopies: 2,
        bestBytes: 2000,
      });
      expect(duplicates.getDuplicates).toHaveBeenCalledWith(owner, { ids: [duplicateId, second] });
      const stored = repository.saveReviewSummaries.mock.calls[0][0];
      expect(stored).toEqual([
        expect.objectContaining({ duplicateId, same: true, suggestable: true, removeCount: 2, removeBytes: 2000 }),
        expect.objectContaining({ duplicateId: second, same: false, suggestable: false, removeCount: 0 }),
      ]);
      expect(repository.deleteReviewSummariesExcept).toHaveBeenCalledWith(ownerId, [duplicateId, second]);

      // the next count reads the stored figures and builds nothing
      repository.getReviewSummaries.mockResolvedValue(stored);
      duplicates.getDuplicates.mockClear();
      await expect(sut.getReviewSummary(owner)).resolves.toEqual(expect.objectContaining({ bestCopies: 2 }));
      expect(duplicates.getDuplicates).not.toHaveBeenCalled();

      // figures stored over a day ago (and past the group's share of six more hours) are built again
      repository.getReviewSummaries.mockResolvedValueOnce([
        { ...stored[0], computedAt: new Date(Date.now() - 31 * 60 * 60 * 1000) },
        stored[1],
      ]);
      duplicates.getDuplicates.mockResolvedValueOnce([]);
      await sut.getReviewSummary(owner);
      expect(duplicates.getDuplicates).toHaveBeenLastCalledWith(owner, { ids: [duplicateId] });
      duplicates.getDuplicates.mockClear();

      // a group whose photos changed, or new keep rules, is built again
      duplicates.getReviewGroupMembers.mockResolvedValue([
        { duplicateId, assetIds: [keeper, copy] },
        { duplicateId: second, assetIds: [secondKeeper, secondCopy] },
      ]);
      duplicates.getDuplicates.mockResolvedValue([]);
      await sut.getReviewSummary(owner);
      expect(duplicates.getDuplicates).toHaveBeenLastCalledWith(owner, { ids: [duplicateId] });
      duplicates.getReviewGroupMembers.mockResolvedValue([
        { duplicateId, assetIds: members },
        { duplicateId: second, assetIds: [secondKeeper, secondCopy] },
      ]);
      duplicates.getKeepRulesKey.mockResolvedValue('["inAlbum"]');
      await sut.getReviewSummary(owner);
      expect(duplicates.getDuplicates).toHaveBeenLastCalledWith(owner, { ids: [duplicateId, second] });
    });

    it('counts a group it may not decide in its lane but never in what can be decided', async () => {
      duplicates.getDuplicates.mockResolvedValue([copies, burst]);
      repository.getGroupMembers.mockResolvedValue([
        ...groupMembers(members, (id) => (id === other ? 'someone-else' : ownerId)),
        ...[secondKeeper, secondCopy].map((id) => ({ id, duplicateId: second, ownerId })),
        // one of the owner's photos this session does not see
        { id: newUuid(), duplicateId: second, ownerId },
      ]);

      await expect(sut.getReviewSummary(owner)).resolves.toEqual({
        same: { groups: 1, editable: 0 },
        alike: { groups: 1, editable: 0 },
        bestGroups: 0,
        bestCopies: 0,
        bestBytes: 0,
      });
    });

    it('leaves a copy that asks for a closer look out of the best-copy totals', async () => {
      duplicates.getDuplicates.mockResolvedValue([{ ...copies, reviewRequiredReasons: ['evidence-unavailable'] }]);
      duplicates.getReviewGroupMembers.mockResolvedValue([{ duplicateId, assetIds: members }]);
      repository.getGroupMembers.mockResolvedValue(groupMembers(members));

      await expect(sut.getReviewSummary(owner)).resolves.toEqual(
        expect.objectContaining({ same: { groups: 1, editable: 1 }, bestGroups: 0, bestCopies: 0 }),
      );
    });

    it('counts a group whose evidence could not be read, but does not store its figures', async () => {
      duplicates.getDuplicates.mockResolvedValue([
        { ...copies, reviewRequiredReasons: ['evidence-unavailable'] },
        burst,
      ]);

      await expect(sut.getReviewSummary(owner)).resolves.toEqual(
        expect.objectContaining({ same: { groups: 1, editable: 1 }, alike: { groups: 1, editable: 1 } }),
      );
      expect(repository.saveReviewSummaries).toHaveBeenCalledWith([expect.objectContaining({ duplicateId: second })]);

      await sut.getReview(owner, { take: 250 });
      expect(repository.saveReviewSummaries).toHaveBeenLastCalledWith([
        expect.objectContaining({ duplicateId: second }),
      ]);
    });

    it('drops the old figures of a stale group that left the review while it was counted', async () => {
      repository.getReviewSummaries.mockResolvedValue([
        {
          duplicateId,
          memberKey: 'members since changed',
          same: true,
          suggestable: true,
          removeCount: 2,
          removeBytes: 2000,
          computedAt: new Date(),
        },
      ]);
      // only the burst is still there when the stale groups are built
      duplicates.getDuplicates.mockResolvedValue([burst]);

      await expect(sut.getReviewSummary(owner)).resolves.toEqual(
        expect.objectContaining({ same: { groups: 0, editable: 0 }, bestGroups: 0, bestCopies: 0 }),
      );
    });

    it('stores the figures of every group a review page builds', async () => {
      duplicates.getDuplicates.mockResolvedValue([copies]);
      await sut.getReview(owner, { take: 250 });
      expect(repository.saveReviewSummaries).toHaveBeenCalledWith([
        expect.objectContaining({ duplicateId, ownerId, same: true, suggestable: true, removeCount: 2 }),
      ]);
    });

    it('still returns the computed figures when storing or pruning cached summaries fails', async () => {
      duplicates.getDuplicates.mockResolvedValue([copies, burst]);
      repository.saveReviewSummaries.mockRejectedValueOnce(new Error('deadlock detected'));
      repository.deleteReviewSummariesExcept.mockRejectedValueOnce(new Error('lock timeout'));

      await expect(sut.getReviewSummary(owner)).resolves.toEqual({
        same: { groups: 1, editable: 1 },
        alike: { groups: 1, editable: 1 },
        bestGroups: 1,
        bestCopies: 2,
        bestBytes: 2000,
      });
    });
  });

  describe('getReview', () => {
    it('reads every group without a page, and only one page with one (FL-1795)', async () => {
      await sut.getReview(owner);
      expect(duplicates.getDuplicates).toHaveBeenLastCalledWith(owner);

      await sut.getReview(owner, { take: 250 });
      expect(duplicates.getDuplicates).toHaveBeenLastCalledWith(owner, { take: 250, after: undefined });

      await sut.getReview(owner, { take: 250, after: duplicateId });
      expect(duplicates.getDuplicates).toHaveBeenLastCalledWith(owner, { take: 250, after: duplicateId });
      // a page reads the members and album names of its own groups only
      expect(repository.getGroupMembers).toHaveBeenLastCalledWith([]);
    });

    it('lists a group the session sees completely as decidable, with its suggestion and evidence', async () => {
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: members.map((id) => asset(id)), suggestedKeepAssetIds: [keeper] },
      ]);

      const [review] = await sut.getReview(owner);

      expect(review).toEqual(
        expect.objectContaining({
          duplicateId,
          kind: DuplicateGroupKind.Duplicates,
          editable: true,
          blockedReason: null,
          hiddenMemberCount: 0,
          suggestedKeepAssetIds: [keeper],
          totalBytes: 3000,
        }),
      );
      expect(review.qualities.map(({ assetId }) => assetId)).toEqual(members);
    });

    it('never decides a group on the part a session sees: photos it does not see block the group', async () => {
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: [asset(keeper), asset(copy)], suggestedKeepAssetIds: [keeper] },
      ]);

      const [review] = await sut.getReview(owner);

      expect(review).toEqual(
        expect.objectContaining({
          editable: false,
          blockedReason: DuplicateGroupBlock.HiddenMembers,
          hiddenMemberCount: 1,
        }),
      );
    });

    it('blocks a group holding another account’s photo, without counting or naming it', async () => {
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: [asset(keeper), asset(copy)], suggestedKeepAssetIds: [keeper] },
      ]);
      repository.getGroupMembers.mockResolvedValue(
        groupMembers([keeper, copy, other], (id) => (id === other ? 'someone-else' : ownerId)),
      );

      const [review] = await sut.getReview(owner);

      expect(review).toEqual(
        expect.objectContaining({
          editable: false,
          blockedReason: DuplicateGroupBlock.OtherOwner,
          hiddenMemberCount: 0,
        }),
      );
      expect(JSON.stringify(review)).not.toContain(other);
    });

    it('names the other owners of a blocked group, and nothing else about them (UT-20)', async () => {
      const second = newUuid();
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: [asset(keeper), asset(copy)], suggestedKeepAssetIds: [keeper] },
      ]);
      repository.getGroupMembers.mockResolvedValue(
        groupMembers([keeper, copy, other, second], (id) =>
          id === other ? 'jamie-id' : id === second ? 'emma-id' : ownerId,
        ),
      );
      repository.getOwnerNames.mockResolvedValue([
        { id: 'jamie-id', name: 'Jamie' },
        { id: 'emma-id', name: 'Emma' },
      ]);

      const [review] = await sut.getReview(owner);

      expect(repository.getOwnerNames).toHaveBeenCalledExactlyOnceWith(['jamie-id', 'emma-id']);
      expect(review.otherOwnerNames).toEqual(['Emma', 'Jamie']);
      const json = JSON.stringify(review);
      for (const hidden of ['jamie-id', 'emma-id', other, second]) {
        expect(json).not.toContain(hidden);
      }
    });

    it('names no one for a group the session may decide or that only hides its own photos', async () => {
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: [asset(keeper), asset(copy)], suggestedKeepAssetIds: [keeper] },
      ]);

      const [review] = await sut.getReview(owner);

      expect(review.blockedReason).toBe(DuplicateGroupBlock.HiddenMembers);
      expect(review.otherOwnerNames).toBeUndefined();
      expect(repository.getOwnerNames).not.toHaveBeenCalled();
    });

    it('never suggests trashing frames of a burst', async () => {
      const frames = members.map((id, index) => asset(id, `2026-09-06T16:24:12.${index}00Z`));
      duplicates.getDuplicates.mockResolvedValue([{ duplicateId, assets: frames, suggestedKeepAssetIds: [keeper] }]);

      const [review] = await sut.getReview(owner);

      expect(review.kind).toBe(DuplicateGroupKind.Burst);
      expect(review.suggestedKeepAssetIds).toEqual([]);
    });

    it('reads retakes minutes apart as look-alikes and suggests no keeper (FL-558)', async () => {
      const retakes = members.map((id, index) => asset(id, `2026-09-06T16:2${index}:12.000Z`));
      duplicates.getDuplicates.mockResolvedValue([{ duplicateId, assets: retakes, suggestedKeepAssetIds: [keeper] }]);

      const [review] = await sut.getReview(owner);

      expect(review.kind).toBe(DuplicateGroupKind.Duplicates);
      expect(review.lookAlike).toBe(true);
      expect(review.suggestedKeepAssetIds).toEqual([]);
    });

    it('passes on that a group is the very same file, and reads it as copies (FL-2090)', async () => {
      const apart = members.map((id, index) => asset(id, `2026-09-06T16:2${index}:12.000Z`));
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: apart, suggestedKeepAssetIds: [keeper], identical: true },
      ]);

      const [review] = await sut.getReview(owner);

      expect(review).toMatchObject({ identical: true, lookAlike: false, suggestedKeepAssetIds: [keeper] });
    });

    it('lists the viewer’s albums for each photo, in one read (FL-558)', async () => {
      duplicates.getDuplicates.mockResolvedValue([
        { duplicateId, assets: members.map((id) => asset(id)), suggestedKeepAssetIds: [keeper] },
      ]);
      repository.getAlbumNames.mockResolvedValue([
        { assetId: keeper, albumName: 'Best of 2025' },
        { assetId: keeper, albumName: 'Summer' },
        { assetId: copy, albumName: 'Summer' },
      ]);

      const [review] = await sut.getReview(owner);

      expect(repository.getAlbumNames).toHaveBeenCalledExactlyOnceWith(ownerId, members);
      expect(review.albums).toEqual(
        members.map((assetId) => ({
          assetId,
          names: assetId === keeper ? ['Best of 2025', 'Summer'] : assetId === copy ? ['Summer'] : [],
        })),
      );
    });
  });

  describe('getHistory', () => {
    it('groups recent decisions by job, newest first, and says which jobs can be undone', async () => {
      const older = newUuidV7();
      repository.listRecent.mockResolvedValue([
        recorded({ operationId: older, appliedAt: new Date(), createdAt: new Date('2026-09-22T10:00:00.000Z') }),
        recorded({ appliedAt: new Date() }),
        recorded({ duplicateId: newUuid(), appliedAt: null }),
      ]);

      const history = await sut.getHistory(elevated);

      expect(history.recent.map(({ operationId: id }) => id)).toEqual([operationId, older]);
      expect(history.recent[0].undoable).toBe(false);
      expect(history.recent[1].undoable).toBe(true);
    });

    it('marks the jobs Frameleaf made itself, merging identical files (FL-416)', async () => {
      const automaticJob = newUuidV7();
      repository.listRecent.mockResolvedValue([
        recorded({ appliedAt: new Date() }),
        recorded({ operationId: automaticJob, duplicateId: newUuid(), appliedAt: new Date() }),
      ]);
      repository.getAutomaticOperationIds.mockResolvedValue(new Set([automaticJob]));

      const history = await sut.getHistory(elevated);

      const byJob = new Map(history.recent.map((batch) => [batch.operationId, batch]));
      expect(byJob.get(automaticJob)?.automatic).toBe(true);
      expect(byJob.get(operationId)?.automatic).toBe(false);
      expect(repository.getAutomaticOperationIds).toHaveBeenCalledWith([operationId, automaticJob]);
    });

    it('offers undo again after an unfinished undo job, never for copies gone for good', async () => {
      const permanentJob = newUuidV7();
      repository.listRecent.mockResolvedValue([
        recorded({ appliedAt: new Date(), undoOperationId: newUuidV7() }),
        recorded({ operationId: permanentJob, appliedAt: new Date(), state: { permanent: true } }),
        recorded({ operationId: newUuidV7(), appliedAt: null, undoneAt: new Date() }),
      ]);

      const history = await sut.getHistory(elevated);

      const byJob = new Map(history.recent.map((batch) => [batch.operationId, batch]));
      expect(byJob.get(operationId)?.undoable).toBe(true);
      expect(byJob.get(operationId)?.groups[0].undoing).toBe(false);
      expect(byJob.get(permanentJob)?.undoable).toBe(false);
      // a decision its job closed without applying is not history
      expect(history.recent).toHaveLength(2);
    });

    it('never names a Locked photo to a session that has not unlocked', async () => {
      repository.listRecent.mockResolvedValue([recorded({ appliedAt: new Date() })]);
      repository.listActiveOperations.mockResolvedValue([
        {
          id: operationId,
          action: MediaOperationBulkAction.ResolveDuplicates,
          duplicateGroups: [group()],
        },
      ]);
      repository.getLockedIds.mockResolvedValue(new Set([copy]));

      const history = await sut.getHistory(owner);

      expect(history).toEqual({ recent: [], active: [] });
    });
  });

  describe('applyGroup', () => {
    it('trashes every photo of a group for trash-all and supports undo back to the group', async () => {
      grantAll();
      repository.getGroupMembers
        .mockResolvedValueOnce(groupMembers(members))
        .mockResolvedValueOnce(groupMembers(members));
      const trashedAt = new Date();
      repository.getAssetStates.mockResolvedValue(
        members.map((id) => ({
          id,
          ownerId,
          duplicateId: null,
          stackId: null,
          status: AssetStatus.Trashed,
          deletedAt: trashedAt,
        })),
      );
      const trashGroup = group({ decision: DuplicateDecisionKind.TrashAll, keepAssetIds: [] });

      const outcomes = await sut.applyGroup(owner, operationId, trashGroup);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId,
          duplicateId,
          operationId,
          decision: DuplicateDecisionKind.TrashAll,
          memberIds: members,
          keepAssetIds: [],
          trashAssetIds: members,
          state: { before: {} },
        }),
      );
      expect(duplicates.resolve).toHaveBeenCalledWith(owner, {
        groups: [{ duplicateId, keepAssetIds: [], trashAssetIds: members }],
      });
      expect(outcomes.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);

      const undoOp = newUuidV7();
      const trashRecord = recorded({
        decision: DuplicateDecisionKind.TrashAll,
        keepAssetIds: [],
        trashAssetIds: members,
        appliedAt: new Date(),
        state: { before: {}, after: {}, permanent: false },
      });
      repository.getById.mockResolvedValue(trashRecord);
      repository.beginUndo.mockResolvedValue(true);

      const undoOutcomes = await sut.undoGroup(owner, undoOp, { ...trashGroup, decisionId: trashRecord.id });

      expect(trash.restoreAssets).toHaveBeenCalledWith(owner, { ids: members });
      expect(repository.relink).toHaveBeenCalledWith(ownerId, members, duplicateId);
      expect(repository.markUndone).toHaveBeenCalledWith(trashRecord.id);
      expect(undoOutcomes.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);
    });

    it('records the keeper’s state before changing anything, then resolves and completes', async () => {
      grantAll();
      repository.getGroupMembers
        .mockResolvedValueOnce(groupMembers(members)) // the check
        .mockResolvedValueOnce(groupMembers(members)); // the apply
      repository.getAssetStates.mockResolvedValue([
        { id: keeper, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Active, deletedAt: null },
        { id: copy, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Trashed, deletedAt: new Date() },
        { id: other, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Trashed, deletedAt: new Date() },
      ]);

      const outcomes = await sut.applyGroup(owner, operationId, group());

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId,
          duplicateId,
          operationId,
          keepAssetIds: [keeper],
          trashAssetIds: [copy, other],
          state: { before: { [keeper]: keeperState() } },
        }),
      );
      expect(duplicates.resolve).toHaveBeenCalledWith(owner, {
        groups: [{ duplicateId, keepAssetIds: [keeper], trashAssetIds: [copy, other] }],
      });
      expect(repository.markApplied).toHaveBeenCalled();
      expect(outcomes).toEqual(members.map((id) => ({ id, status: MediaOperationItemStatus.Ok })));
    });

    it('says what to do when a Locked copy’s private note has nowhere to go (FL-2490)', async () => {
      grantAll();
      repository.getGroupMembers.mockResolvedValue(groupMembers(members));
      duplicates.resolve.mockResolvedValue([
        { id: duplicateId, success: false, error: 'validation', errorMessage: LOCKED_NOTE_MESSAGE },
      ]);
      const outcomes = await sut.applyGroup(owner, operationId, group());
      const reasonKey = 'frameleaf_bulk_reason_group_locked_note';
      // skipped, so it gets no automatic retry
      expect(outcomes).toEqual(members.map((id) => ({ id, status: 'skipped', reasonKey })));
      // the log must not tell that there is a Locked copy
      expect(warn).not.toHaveBeenCalled();
      expect(repository.markApplied).not.toHaveBeenCalled();
    });

    it.each([
      [DUPLICATE_DISPOSAL_REFUSALS.damagedKeeper, DuplicateDecisionReason.DamagedKeeper],
      [DUPLICATE_DISPOSAL_REFUSALS.protectedCopy, DuplicateDecisionReason.ProtectedCopy],
    ])('says why a protected group was refused, without a retry: %s', async (errorMessage, reasonKey) => {
      grantAll();
      duplicates.resolve.mockResolvedValue([{ id: duplicateId, success: false, errorMessage }]);

      const outcomes = await sut.applyGroup(owner, operationId, group());

      // skipped, not failed: only failed items get the automatic retry
      expect(outcomes).toEqual(members.map((id) => ({ id, status: MediaOperationItemStatus.Skipped, reasonKey })));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(errorMessage));
      expect(repository.markApplied).not.toHaveBeenCalled();
    });

    it('still fails, and logs, a group that could not be resolved for another reason', async () => {
      grantAll();
      duplicates.resolve.mockResolvedValue([{ id: duplicateId, success: false, error: 'unknown' }]);

      const outcomes = await sut.applyGroup(owner, operationId, group());

      expect(outcomes.every(({ status }) => status === MediaOperationItemStatus.Failed)).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unknown'));
    });

    it('skips a group whose photos changed after the owner reviewed it', async () => {
      grantAll();
      repository.getGroupMembers.mockResolvedValue(groupMembers([keeper, copy]));

      const outcomes = await sut.applyGroup(owner, operationId, group());

      expect(repository.create).not.toHaveBeenCalled();
      expect(duplicates.resolve).not.toHaveBeenCalled();
      expect(outcomes).toEqual(
        members.map((id) => ({
          id,
          status: MediaOperationItemStatus.Skipped,
          reasonKey: DuplicateDecisionReason.Changed,
        })),
      );
    });

    it('refuses a group holding another account’s photo exactly as one that does not exist', async () => {
      grantAll();
      repository.getGroupMembers.mockResolvedValueOnce(
        groupMembers(members, (id) => (id === other ? 'someone-else' : ownerId)),
      );
      const foreign = await sut.applyGroup(owner, operationId, group());
      repository.getGroupMembers.mockResolvedValueOnce([]);
      const missing = await sut.applyGroup(owner, operationId, group());

      expect(duplicates.resolve).not.toHaveBeenCalled();
      expect(foreign[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.NotFound }));
      expect(missing[0]).toEqual(foreign[0]);
    });

    it('answers a replayed batch from the record instead of deciding the group twice', async () => {
      repository.getForOperation.mockResolvedValue(recorded({ appliedAt: new Date() }));

      const outcomes = await sut.applyGroup(owner, operationId, group());

      expect(duplicates.resolve).not.toHaveBeenCalled();
      expect(outcomes.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);
    });

    it('finishes a half-applied group with only the photos still in it, so no keeper is merged twice', async () => {
      repository.getForOperation.mockResolvedValue(recorded());
      repository.getGroupMembers.mockResolvedValue(groupMembers([copy, other]));
      repository.getAssetStates.mockResolvedValue([
        { id: keeper, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Active, deletedAt: null },
        { id: copy, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Trashed, deletedAt: new Date() },
        { id: other, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Trashed, deletedAt: new Date() },
      ]);

      await sut.applyGroup(owner, operationId, group());

      expect(duplicates.resolve).toHaveBeenCalledWith(owner, {
        groups: [{ duplicateId, keepAssetIds: [], trashAssetIds: [copy, other] }],
      });
    });

    it('lets a retry finish the same half-applied decision, and hands the record to the retry', async () => {
      const failedJob = newUuidV7();
      repository.getUnfinished.mockResolvedValue(recorded({ operationId: failedJob }));
      repository.getOperation.mockResolvedValue({ id: operationId, status: 'rendering', retryOfId: failedJob });

      await sut.applyGroup(owner, operationId, group());

      expect(repository.adopt).toHaveBeenCalledWith(expect.any(String), operationId);
      expect(duplicates.resolve).toHaveBeenCalled();
    });

    it('leaves a different half-applied decision for the owner to review again', async () => {
      const failedJob = newUuidV7();
      repository.getUnfinished.mockResolvedValue(recorded({ operationId: failedJob, keepAssetIds: [copy] }));
      repository.getOperation.mockResolvedValue({ id: operationId, status: 'rendering', retryOfId: failedJob });

      const outcomes = await sut.applyGroup(owner, operationId, group());

      expect(duplicates.resolve).not.toHaveBeenCalled();
      expect(outcomes[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.Changed }));
    });

    it('never touches a group another running job is deciding', async () => {
      const otherJob = newUuidV7();
      repository.getUnfinished.mockResolvedValue(recorded({ operationId: otherJob }));
      repository.getOperation.mockImplementation((id: string) =>
        Promise.resolve({ id, status: id === otherJob ? 'rendering' : 'rendering', retryOfId: null }),
      );

      const outcomes = await sut.applyGroup(owner, operationId, group());

      expect(repository.close).not.toHaveBeenCalled();
      expect(duplicates.resolve).not.toHaveBeenCalled();
      expect(outcomes[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.Changed }));
    });

    it.each([true, false])(
      'records the kept photo again before a retry only while the group is untouched: %s',
      async (untouched) => {
        const old = keeperState();
        const now = keeperState({ note: { length: 8, hash: 'the owner wrote it since' } });
        repository.getForOperation.mockResolvedValue(recorded({ state: { before: { [keeper]: old } } }));
        repository.getGroupMembers.mockResolvedValue(groupMembers(untouched ? members : []));
        repository.getKeeperStates.mockResolvedValue(new Map([[keeper, now]]));
        const trashed = {
          ownerId,
          duplicateId: null,
          stackId: null,
          status: AssetStatus.Trashed,
          deletedAt: new Date(),
        };
        repository.getAssetStates.mockResolvedValue([
          { ...trashed, id: keeper, status: AssetStatus.Active, deletedAt: null },
          { ...trashed, id: copy },
          { ...trashed, id: other },
        ]);

        await sut.applyGroup(owner, operationId, group());

        const before = { [keeper]: untouched ? now : old };
        const state = expect.objectContaining({ before });
        expect(repository.markApplied).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ state }));
        expect(repository.updateState).toHaveBeenCalledTimes(untouched ? 1 : 0);
        if (untouched) {
          const [recordedAt] = repository.updateState.mock.invocationCallOrder;
          expect(recordedAt).toBeLessThan(duplicates.resolve.mock.invocationCallOrder[0]);
        }
      },
    );

    it('closes a decision whose job ended with nobody retrying it, so the group can be decided again', async () => {
      grantAll();
      const deadJob = newUuidV7();
      repository.getUnfinished.mockResolvedValue(recorded({ operationId: deadJob, keepAssetIds: [copy] }));
      repository.getOperation.mockImplementation((id: string) =>
        Promise.resolve({ id, status: id === deadJob ? 'failed' : 'rendering', retryOfId: null }),
      );

      await sut.applyGroup(owner, operationId, group());

      expect(repository.close).toHaveBeenCalled();
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ operationId, keepAssetIds: [keeper] }));
    });

    it('never decides a photo that joined the group after the review', async () => {
      repository.getForOperation.mockResolvedValue(recorded({ decision: DuplicateDecisionKind.KeepAll }));
      repository.getGroupMembers.mockResolvedValue(groupMembers([...members, newUuid()]));

      const outcomes = await sut.applyGroup(owner, operationId, group({ decision: DuplicateDecisionKind.KeepAll }));

      expect(repository.unlink).not.toHaveBeenCalled();
      expect(outcomes[0]).toEqual(expect.objectContaining({ status: MediaOperationItemStatus.Failed }));
    });

    it('keeps every photo by taking exactly the reviewed photos out of the group', async () => {
      grantAll();

      await sut.applyGroup(owner, operationId, group({ decision: DuplicateDecisionKind.KeepAll, keepAssetIds: [] }));

      expect(repository.unlink).toHaveBeenCalledWith(ownerId, members, duplicateId);
      expect(duplicates.delete).not.toHaveBeenCalled();
      expect(duplicates.resolve).not.toHaveBeenCalled();
    });

    it('records a decision whose copies were deleted for good as one that cannot be undone', async () => {
      grantAll();
      repository.getAssetStates.mockResolvedValue([
        { id: keeper, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Active, deletedAt: null },
        { id: copy, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Deleted, deletedAt: new Date() },
        { id: other, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Deleted, deletedAt: new Date() },
      ]);

      await sut.applyGroup(owner, operationId, group());

      expect(repository.markApplied).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ state: expect.objectContaining({ permanent: true }) }),
      );
    });

    it('stacks the whole group with the chosen cover on top', async () => {
      grantAll();
      repository.getAssetStates.mockResolvedValue(
        members.map((id) => ({ id, ownerId, duplicateId, stackId: null, status: AssetStatus.Active, deletedAt: null })),
      );

      await sut.applyGroup(owner, operationId, group({ decision: DuplicateDecisionKind.Stack, keepAssetIds: [copy] }));

      expect(stacks.create).toHaveBeenCalledWith(owner, { assetIds: [copy, keeper, other] });
      expect(repository.unlink).toHaveBeenCalledWith(ownerId, members, duplicateId);
      expect(repository.markApplied).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ stackId: 'stack-1' }),
      );
    });
  });

  describe('undoGroup', () => {
    const undoOperationId = newUuidV7();
    const applied = (overrides: Partial<DuplicateDecision> = {}) =>
      recorded({
        appliedAt: new Date(),
        state: {
          before: { [keeper]: keeperState({ description: 'mine' }) },
          after: { [keeper]: keeperState({ description: 'mine\ntheirs', albumIds: ['album-1'] }) },
        },
        ...overrides,
      });
    const undoGroupOf = (decision: DuplicateDecision) => ({ ...group(), decisionId: decision.id });
    const statesAfterKeepers = () => [
      { id: keeper, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Active, deletedAt: null },
      { id: copy, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Trashed, deletedAt: new Date() },
      { id: other, ownerId, duplicateId: null, stackId: null, status: AssetStatus.Trashed, deletedAt: new Date() },
    ];

    it.each([false, true])('undo restores only an unchanged transferred motion link (newer=%s)', async (newer) => {
      const decision = applied({
        state: {
          before: { [keeper]: keeperState({ livePhotoVideoId: null }) },
          after: { [keeper]: keeperState({ livePhotoVideoId: 'original-motion' }) },
        },
      });
      grantAll();
      repository.getById.mockResolvedValue(decision);
      repository.getAssetStates.mockImplementation((ids: string[]) =>
        Promise.resolve(statesAfterKeepers().filter(({ id }) => ids.includes(id))),
      );
      repository.getKeeperStates.mockResolvedValue(
        new Map([[keeper, keeperState({ livePhotoVideoId: newer ? 'newer-motion' : 'original-motion' })]]),
      );
      await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));
      if (newer) {
        expect(repository.restoreKeeperMotion).not.toHaveBeenCalled();
      } else {
        expect(repository.restoreKeeperMotion).toHaveBeenCalledWith(ownerId, keeper, 'original-motion');
        expect(assets.notifyVisibilityChanged).toHaveBeenCalledWith([keeper], ownerId);
      }
    });

    it('restores the trashed copies, takes back what the merge added and puts the group back', async () => {
      const decision = applied();
      grantAll();
      repository.getById.mockResolvedValue(decision);
      repository.getAssetStates.mockImplementation((ids: string[]) =>
        Promise.resolve(statesAfterKeepers().filter(({ id }) => ids.includes(id))),
      );
      repository.getKeeperStates.mockResolvedValue(
        new Map([[keeper, keeperState({ description: 'mine\ntheirs', albumIds: ['album-1'] })]]),
      );

      const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));

      expect(repository.beginUndo).toHaveBeenCalledWith(decision.id, undoOperationId, undefined);
      expect(trash.restoreAssets).toHaveBeenCalledWith(owner, { ids: [copy, other] });
      expect(assets.updateAll).toHaveBeenCalledWith(owner, { ids: [keeper], description: 'mine' });
      expect(albums.removeAssets).toHaveBeenCalledWith(owner, 'album-1', { ids: [keeper] });
      expect(repository.relink).toHaveBeenCalledWith(ownerId, members, duplicateId);
      expect(repository.markUndone).toHaveBeenCalledWith(decision.id);
      expect(outcomes.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);
    });

    it.each([
      { before: { latitude: null, longitude: null }, newer: false, restores: true },
      { before: { latitude: 0, longitude: 0 }, newer: false, restores: true },
      { before: { latitude: null, longitude: null }, newer: true, restores: false },
      { before: { latitude: null, longitude: 0 }, newer: false, restores: false },
    ])(
      'restores an original coordinate pair $before only without a newer edit=$newer',
      async ({ before, newer, restores }) => {
        const after = keeperState({ latitude: 51, longitude: -115 });
        const decision = applied({
          state: { before: { [keeper]: keeperState(before) }, after: { [keeper]: after } },
        });
        grantAll();
        repository.getById.mockResolvedValue(decision);
        repository.getAssetStates.mockImplementation((ids: string[]) =>
          Promise.resolve(statesAfterKeepers().filter(({ id }) => ids.includes(id))),
        );
        repository.getKeeperStates.mockResolvedValue(
          new Map([[keeper, newer ? { ...after, latitude: 52, longitude: -114 } : after]]),
        );
        const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));
        expect(outcomes.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);
        if (restores) expect(assets.updateAll).toHaveBeenCalledWith(owner, { ids: [keeper], ...before });
        else expect(assets.updateAll).not.toHaveBeenCalled();
      },
    );

    it('never overwrites a newer edit, and never changes the visibility of a Locked keeper', async () => {
      const decision = applied({
        state: {
          before: { [keeper]: keeperState({ description: 'mine', visibility: AssetVisibility.Timeline }) },
          after: { [keeper]: keeperState({ description: 'mine\ntheirs', visibility: AssetVisibility.Archive }) },
        },
      });
      grantAll();
      repository.getById.mockResolvedValue(decision);
      repository.getAssetStates.mockImplementation((ids: string[]) =>
        Promise.resolve(statesAfterKeepers().filter(({ id }) => ids.includes(id))),
      );
      repository.getKeeperStates.mockResolvedValue(
        new Map([[keeper, keeperState({ description: 'edited since', visibility: AssetVisibility.Archive })]]),
      );
      repository.getLockedIds.mockResolvedValue(new Set([keeper]));

      await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));

      expect(assets.updateAll).not.toHaveBeenCalled();
    });

    it('carries on an undo whose job ended unfinished, without reading its half-done work as a change', async () => {
      const stalledUndo = newUuidV7();
      const decision = applied({ undoOperationId: stalledUndo });
      repository.getById.mockResolvedValue(decision);
      repository.getOperation.mockResolvedValue({ id: stalledUndo, status: 'failed', retryOfId: null });
      // half undone: a copy is already back from the trash, which a fresh check would call a change
      repository.getAssetStates.mockImplementation((ids: string[]) =>
        Promise.resolve(
          statesAfterKeepers()
            .map((state) => (state.id === copy ? { ...state, status: AssetStatus.Active, deletedAt: null } : state))
            .filter(({ id }) => ids.includes(id)),
        ),
      );

      const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));

      expect(repository.beginUndo).toHaveBeenCalledWith(decision.id, undoOperationId, stalledUndo);
      expect(trash.restoreAssets).toHaveBeenCalledWith(owner, { ids: [other] });
      expect(outcomes.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);
    });

    it('leaves a decision alone while another undo job is still working on it', async () => {
      const runningUndo = newUuidV7();
      repository.getById.mockResolvedValue(applied({ undoOperationId: runningUndo }));
      repository.getOperation.mockResolvedValue({ id: runningUndo, status: 'rendering', retryOfId: null });

      const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(applied()));

      expect(repository.beginUndo).not.toHaveBeenCalled();
      expect(outcomes[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.Undone }));
    });

    it('cannot undo once a trashed copy has been deleted for good', async () => {
      const decision = applied();
      repository.getById.mockResolvedValue(decision);
      repository.getAssetStates.mockResolvedValue(statesAfterKeepers().filter(({ id }) => id !== other));

      const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));

      expect(repository.beginUndo).not.toHaveBeenCalled();
      expect(trash.restoreAssets).not.toHaveBeenCalled();
      expect(outcomes[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.Deleted }));
    });

    it('cannot undo a decision whose photos joined another group since', async () => {
      const decision = applied();
      repository.getById.mockResolvedValue(decision);
      repository.getAssetStates.mockResolvedValue(
        statesAfterKeepers().map((state) => (state.id === keeper ? { ...state, duplicateId: newUuid() } : state)),
      );

      const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));

      expect(outcomes[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.UndoChanged }));
    });

    it('answers a replayed undo as done, and another account’s decision as not found', async () => {
      const done = applied({ undoneAt: new Date(), undoOperationId });
      repository.getById.mockResolvedValueOnce(done).mockResolvedValueOnce(undefined);

      const replayed = await sut.undoGroup(owner, undoOperationId, undoGroupOf(done));
      const foreign = await sut.undoGroup(owner, undoOperationId, undoGroupOf(done));

      expect(replayed.every(({ status }) => status === MediaOperationItemStatus.Ok)).toBe(true);
      expect(foreign[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.NotFound }));
      expect(repository.relink).not.toHaveBeenCalled();
    });

    it('takes a stack it made apart only while it is still exactly the group', async () => {
      const decision = applied({
        decision: DuplicateDecisionKind.Stack,
        stackId: 'stack-1',
        trashAssetIds: [],
        state: {},
      });
      grantAll();
      repository.getById.mockResolvedValue(decision);
      repository.getAssetStates.mockResolvedValue(
        members.map((id) => ({
          id,
          ownerId,
          duplicateId: null,
          stackId: 'stack-1',
          status: AssetStatus.Active,
          deletedAt: null,
        })),
      );
      repository.getStackAssetIds.mockResolvedValue([...members, newUuid()]);

      const outcomes = await sut.undoGroup(owner, undoOperationId, undoGroupOf(decision));

      expect(stacks.delete).not.toHaveBeenCalled();
      expect(outcomes[0]).toEqual(expect.objectContaining({ reasonKey: DuplicateDecisionReason.UndoChanged }));
    });
  });
});
