import { BadRequestException, ConflictException } from '@nestjs/common';
import { TrashBookmarkFilter, TrashItemSort, UtilityActivityAction, UtilityActivityTool } from 'src/dtos/trash.dto.js';
import { AssetStatus, AssetType, JobName, JobStatus } from 'src/enum.js';
import { TrashService as TrashSvc } from 'src/services/trash.service.js';
import {
  TrashReviewAction,
  type TrashReviewRow,
  type TrashScopeRow,
  trashReviewToken,
} from 'src/utils/trash-review.js';
import * as authFixtureModule from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { authStub } = authFixtureModule;
const trashedAt = new Date('2026-09-20T10:00:00.000Z');

const scopeRow = (id: string, overrides: Partial<TrashScopeRow> = {}): TrashScopeRow => ({
  id,
  ownerId: 'user-id',
  status: AssetStatus.Trashed,
  deletedAt: trashedAt,
  isLocked: false,
  ...overrides,
});

const reviewRow = (id: string, overrides: Partial<TrashReviewRow> = {}): TrashReviewRow => ({
  ...scopeRow(id),
  originalFileName: `${id}.jpg`,
  fileSizeInByte: 1000,
  sharesOriginal: false,
  ...overrides,
});

describe('TrashService', registerTrashServiceSpecs);
function registerTrashServiceSpecs() {
  let sut: TrashSvc, mocks: ServiceMocks;
  const initHarness = () => {
    const harness = newTestService(TrashSvc);
    sut = harness.sut;
    mocks = harness.mocks;
    mocks.trash.getBookmarkSummary.mockResolvedValue({ count: 0, oldestDeletedAt: null });
  };
  beforeEach(initHarness);
  it('constructs the service instance', specCase_1);
  function specCase_1() {
    expect(sut).toBeDefined();
  }
  /** Apply the service's verify callback to `rows`, as the repository does inside its transaction. */
  const applyAgainst = (rows: TrashScopeRow[]) =>
    mocks.trash.applyReviewed.mockImplementation((_userId, _action, _ids, _options, verify) =>
      Promise.resolve(verify(rows, []) ? rows.map((row) => row.id) : null),
    );

  it('starts the days of older saved links when the server starts (FL-2026)', async () => {
    mocks.trash.startBookmarkClock.mockResolvedValue(new Date());
    await sut.onBootstrap();
    expect(mocks.trash.startBookmarkClock).toHaveBeenCalledOnce();
  });

  describe('getEveryone (FL-365)', () => {
    it('adds up every account and counts what a shorter keep time removes tonight', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: true, days: 30 } });
      mocks.trash.getEveryone.mockResolvedValue([
        { userId: 'user-1', name: 'Taylor', count: '8', bytes: '62000000', oldestDeletedAt: trashedAt, older: '3' },
        { userId: 'user-2', name: 'Morgan', count: '2', bytes: '1000', oldestDeletedAt: trashedAt, older: '1' },
      ]);

      await expect(sut.getEveryone({ days: 7 })).resolves.toEqual({
        count: 10,
        bytes: 62_001_000,
        days: 7,
        removedTonight: 4,
        trashEnabled: true,
        tidyUpOn: true,
        accounts: [
          expect.objectContaining({ userId: 'user-1', count: 8, oldestDeletedAt: trashedAt.toISOString() }),
          expect.objectContaining({ userId: 'user-2', count: 2, bytes: 1000 }),
        ],
      });
      const [before] = mocks.trash.getEveryone.mock.calls[0];
      expect(Date.now() - before.getTime()).toBeGreaterThan(6.9 * 86_400_000);
    });

    it('uses the saved keep time when none is proposed', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: true, days: 30 } });
      mocks.trash.getEveryone.mockResolvedValue([]);
      await expect(sut.getEveryone({})).resolves.toEqual(expect.objectContaining({ days: 30, count: 0 }));
    });

    it('with the Trash off, leaves out saved links that are still kept (FL-2026)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: false, days: 30 } });
      mocks.trash.getEveryone.mockResolvedValue([]);
      mocks.trash.startBookmarkClock.mockResolvedValue(new Date());
      await sut.getEveryone({});
      expect(mocks.trash.getEveryone).toHaveBeenLastCalledWith(expect.any(Date), true);
      mocks.trash.startBookmarkClock.mockResolvedValue(new Date(Date.now() - 31 * 86_400_000));
      await sut.getEveryone({});
      expect(mocks.trash.getEveryone).toHaveBeenLastCalledWith(expect.any(Date), false);
    });
  });

  it('with the Trash off, leaves saved links that are kept longer out of "going this week" (FL-2026)', async () => {
    mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: false, days: 30 } });
    mocks.trash.startBookmarkClock.mockResolvedValue(new Date());
    const only = { page: 1, bookmarks: TrashBookmarkFilter.Only, goingWithinDays: 7 };
    await expect(sut.getItems(authStub.user1, only as never)).resolves.toEqual({ items: [], total: 0, nextPage: null });
    expect(mocks.trash.getItems).not.toHaveBeenCalled();
  });

  describe('restoring sequenced assets', suiteBlock_2);
  function suiteBlock_2() {
    it('C2 awaits durable wake and suppresses broad restore only for the committed sequenced IDs', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['sequenced', 'ordinary']));
      mocks.trash.restoreAll.mockImplementation((_ids, _auth, capture) => {
        capture?.(['sequenced']);
        return Promise.resolve(['sequenced', 'ordinary']);
      });
      mocks.trash.enqueueLocalEffects.mockResolvedValue(1);
      expect(await sut.restoreAssets(authStub.user1, { ids: ['sequenced', 'ordinary'] })).toEqual({ count: 2 });
      expect(mocks.trash.enqueueLocalEffects).toHaveBeenCalledOnce();
      expect(mocks.event.emit).toHaveBeenCalledExactlyOnceWith('AssetRestoreAll', {
        assetIds: ['ordinary'],
        userId: authStub.user1.user.id,
      });
    });
  }
  describe('Locked media (FL-34)', () => {
    it('should restore and empty Locked media in the trash only from an elevated session', async () => {
      const elevated = authStub.adminWithElevatedPermission;
      mocks.trash.applyReviewed.mockResolvedValue([]);

      await sut.restore(elevated);
      await sut.empty(elevated);

      expect(mocks.trash.applyReviewed).toHaveBeenCalledWith(
        elevated.user.id,
        TrashReviewAction.RestoreAll,
        undefined,
        { lockedOwnerId: elevated.user.id, privacy: { revealLockedOwnerId: elevated.user.id } },
        expect.any(Function),
        elevated,
        expect.any(Function),
      );
      expect(mocks.trash.applyReviewed).toHaveBeenCalledWith(
        elevated.user.id,
        TrashReviewAction.Empty,
        undefined,
        { lockedOwnerId: elevated.user.id, privacy: { revealLockedOwnerId: elevated.user.id } },
        expect.any(Function),
      );
    });

    it('says when the next item goes and what emptying frees (FL-539)', async () => {
      mocks.trash.getSummary.mockResolvedValue({
        count: 2,
        offline: 0,
        bytes: 3000,
        pendingDeletion: 0,
        oldestDeletedAt: new Date('2026-10-01T00:00:00.000Z'),
      });
      mocks.trash.getFreedBytes.mockResolvedValue(1000);
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: true, days: 30 } });

      await expect(sut.getSummary(authStub.user1)).resolves.toEqual({
        count: 2,
        offline: 0,
        bytes: 3000,
        pendingDeletion: 0,
        nextGoesAt: '2026-10-31T00:00:00.000Z',
        freesBytes: 1000,
        bookmarks: { count: 0, nextGoesAt: null },
      });
      // counted in the database, never by reading every row of the trash
      expect(mocks.trash.getFreedBytes).toHaveBeenCalledWith('user-id', TrashReviewAction.Empty, { privacy: {} });
      expect(mocks.trash.getReviewRows).not.toHaveBeenCalled();
    });

    it('with the Trash off, says until when saved links are still kept (FL-2026)', async () => {
      const startedAt = new Date(Date.now() - 86_400_000);
      mocks.trash.getSummary.mockResolvedValue({
        count: 0,
        offline: 0,
        bytes: 0,
        pendingDeletion: 0,
        oldestDeletedAt: null,
      });
      mocks.trash.getBookmarkSummary.mockResolvedValue({ count: 1, oldestDeletedAt: startedAt });
      mocks.trash.startBookmarkClock.mockResolvedValue(startedAt);
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: false, days: 30 } });

      const summary = await sut.getSummary(authStub.user1);
      expect(summary.bookmarks).toEqual({
        count: 1,
        nextGoesAt: new Date(startedAt.getTime() + 30 * 86_400_000).toISOString(),
      });
    });

    it('should never widen an ordinary session to Locked media', async () => {
      mocks.trash.getSummary.mockResolvedValue({
        count: 0,
        offline: 0,
        bytes: 0,
        pendingDeletion: 0,
        oldestDeletedAt: null,
      });

      await sut.getSummary(authStub.user1);

      expect(mocks.trash.getSummary).toHaveBeenCalledWith('user-id', { privacy: {} });
    });
  });

  describe('privacy filters (FL-47)', () => {
    it('should keep hidden sensitive media out of an ordinary session', async () => {
      const auth = { ...authStub.user1, hideNsfwAssets: true };
      mocks.trash.getSummary.mockResolvedValue({
        count: 0,
        offline: 0,
        bytes: 0,
        pendingDeletion: 0,
        oldestDeletedAt: null,
      });

      await sut.getSummary(auth);

      expect(mocks.trash.getSummary).toHaveBeenCalledWith('user-id', { privacy: { excludeNsfw: true } });
    });

    it('should apply suppressed people, pets and tags to the review', async () => {
      const hiddenContent = {
        userId: 'user-id',
        includeNsfw: false,
        tagIds: ['tag-1'],
        personIds: [],
        petIds: [],
        scope: 'owned' as const,
      };
      const auth = { ...authStub.user1, hiddenContent };
      mocks.trash.getReviewRows.mockResolvedValue([reviewRow('asset-1')]);

      await sut.review(auth, { action: TrashReviewAction.Empty });

      expect(mocks.trash.getReviewRows).toHaveBeenCalledWith('user-id', TrashReviewAction.Empty, undefined, {
        privacy: { hiddenContent },
      });
    });
  });

  describe('getItems', () => {
    it('should map a page of the trash', async () => {
      mocks.trash.getItems.mockResolvedValue({
        items: [
          {
            id: 'asset-1',
            originalFileName: 'Lake morning.mov',
            type: AssetType.Video,
            status: AssetStatus.Trashed,
            fileSizeInByte: '4819000000',
            deletedAt: trashedAt,
            isLocked: false,
            isOffline: false,
          },
        ],
        hasNextPage: true,
        total: 3,
      });

      await expect(
        sut.getItems(authStub.user1, { query: '  lake  morning ', sort: TrashItemSort.Size, size: 1 }),
      ).resolves.toEqual({
        items: [
          {
            id: 'asset-1',
            originalFileName: 'Lake morning.mov',
            type: AssetType.Video,
            fileSizeInByte: 4_819_000_000,
            trashedAt: trashedAt.toISOString(),
            isLocked: false,
            isOffline: false,
          },
        ],
        total: 3,
        nextPage: '2',
      });

      expect(mocks.trash.getItems).toHaveBeenCalledWith('user-id', {
        privacy: {},
        terms: ['lake', 'morning'],
        type: undefined,
        order: TrashItemSort.Size,
        page: 1,
        size: 1,
      });
    });
  });

  describe('going soon (FL-519)', () => {
    beforeEach(() => {
      mocks.trash.getItems.mockResolvedValue({ items: [], hasNextPage: false, total: 0 });
    });

    it('lists only what is removed for good within the days asked, going soonest first', async () => {
      vi.useFakeTimers({ now: new Date('2026-10-23T12:00:00.000Z') });
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: true, days: 30 } });

      await sut.getItems(authStub.user1, { goingWithinDays: 7, sort: TrashItemSort.Soonest });

      // removed 30 days after deletion, so going within 7 days = deleted 23 or more days ago
      expect(mocks.trash.getItems).toHaveBeenCalledWith(
        'user-id',
        expect.objectContaining({
          deletedBefore: new Date('2026-09-30T12:00:00.000Z'),
          order: TrashItemSort.Soonest,
        }),
      );
      vi.useRealTimers();
    });

    it('lists everything while the trash is off, because it all goes tonight', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: false, days: 30 } });

      await sut.getItems(authStub.user1, { goingWithinDays: 7 });

      expect(mocks.trash.getItems).toHaveBeenCalledWith(
        'user-id',
        expect.objectContaining({ deletedBefore: undefined }),
      );
    });
  });

  describe('missing external originals', () => {
    it("should mark only the library scan's missing originals, not trashed items whose file went missing", async () => {
      const row = {
        originalFileName: 'a.jpg',
        type: AssetType.Image,
        fileSizeInByte: null,
        deletedAt: trashedAt,
        isLocked: false,
        isOffline: true,
      };
      mocks.trash.getItems.mockResolvedValue({
        items: [
          { ...row, id: 'scan', status: AssetStatus.Active },
          { ...row, id: 'owner', status: AssetStatus.Trashed },
        ],
        hasNextPage: false,
        total: 2,
      });

      const { items } = await sut.getItems(authStub.user1, {});

      expect(items.map(({ id, isOffline }) => ({ id, isOffline }))).toEqual([
        { id: 'scan', isOffline: true },
        { id: 'owner', isOffline: false },
      ]);
    });
  });

  describe('review', () => {
    it('should refuse a move to the trash while the trash is turned off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ trash: { enabled: false } });

      await expect(sut.review(authStub.user1, { action: TrashReviewAction.Trash, ids: ['asset-1'] })).rejects.toThrow(
        'Trash is turned off',
      );
      expect(mocks.trash.getReviewRows).not.toHaveBeenCalled();
    });

    it('should require chosen items for a delete', async () => {
      await expect(sut.review(authStub.user1, { action: TrashReviewAction.Delete, ids: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.trash.getReviewRows).not.toHaveBeenCalled();
    });

    it('should require owner access to chosen items', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(
        sut.review(authStub.user1, { action: TrashReviewAction.Delete, ids: ['asset-1'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.trash.getReviewRows).not.toHaveBeenCalled();
    });

    it('should refuse when a chosen item is no longer in the trash', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1', 'asset-2']));
      mocks.trash.getReviewRows.mockResolvedValue([reviewRow('asset-1')]);

      await expect(
        sut.review(authStub.user1, { action: TrashReviewAction.Delete, ids: ['asset-1', 'asset-2'] }),
      ).rejects.toThrow('A chosen item changed or is no longer available');
    });

    it('should refuse to review an empty trash', async () => {
      mocks.trash.getReviewRows.mockResolvedValue([]);

      await expect(sut.review(authStub.user1, { action: TrashReviewAction.Empty })).rejects.toThrow(
        'Your trash is already empty',
      );
    });

    it('should summarise the reviewed set without promising space from shared originals', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1', 'asset-2']));
      const rows = [
        reviewRow('asset-1', { originalFileName: 'b.jpg', fileSizeInByte: '3000' }),
        reviewRow('asset-2', { originalFileName: 'a.jpg', fileSizeInByte: 2000, sharesOriginal: true }),
      ];
      mocks.trash.getReviewRows.mockResolvedValue(rows);

      await expect(
        sut.review(authStub.user1, { action: TrashReviewAction.Delete, ids: ['asset-1', 'asset-2', 'asset-1'] }),
      ).resolves.toEqual({
        action: TrashReviewAction.Delete,
        count: 2,
        bytes: 5000,
        retainedOriginals: 1,
        retainedBytes: 2000,
        names: ['a.jpg', 'b.jpg'],
        token: trashReviewToken('user-id', TrashReviewAction.Delete, rows),
      });
      expect(mocks.trash.getReviewRows).toHaveBeenCalledWith(
        'user-id',
        TrashReviewAction.Delete,
        ['asset-1', 'asset-2'],
        { privacy: {} },
      );
    });

    it('should ignore ids for the whole-trash actions', async () => {
      mocks.trash.getReviewRows.mockResolvedValue([reviewRow('asset-1')]);

      await sut.review(authStub.user1, { action: TrashReviewAction.Empty, ids: ['asset-9'] });

      expect(mocks.access.asset.checkOwnerAccess).not.toHaveBeenCalled();
      expect(mocks.trash.getReviewRows).toHaveBeenCalledWith('user-id', TrashReviewAction.Empty, undefined, {
        privacy: {},
      });
    });
  });

  describe('utility activity (FL-47)', () => {
    const moved = [scopeRow('asset-1', { status: AssetStatus.Active, deletedAt: null })];
    const items = [{ assetId: 'asset-1', fileName: 'Lake.mov', bytes: 4_000_000_000 }];

    beforeEach(() => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.trash.getActivityItems.mockResolvedValue(items);
      mocks.trash.addUtilityActivity.mockResolvedValue(true);
    });

    it('records a move to the trash made from Large files', async () => {
      applyAgainst(moved);
      const token = trashReviewToken('user-id', TrashReviewAction.Trash, moved);

      await sut.apply(authStub.user1, {
        action: TrashReviewAction.Trash,
        ids: ['asset-1'],
        token,
        source: UtilityActivityTool.LargeFiles,
      });

      expect(mocks.trash.getActivityItems).toHaveBeenCalledWith('user-id', ['asset-1']);
      expect(mocks.trash.addUtilityActivity).toHaveBeenCalledWith({
        userId: 'user-id',
        tool: UtilityActivityTool.LargeFiles,
        action: UtilityActivityAction.Trash,
        items,
      });
    });

    it('records an undo as a restore', async () => {
      const trashed = [scopeRow('asset-1')];
      applyAgainst(trashed);
      const token = trashReviewToken('user-id', TrashReviewAction.Restore, trashed);

      await sut.apply(authStub.user1, {
        action: TrashReviewAction.Restore,
        ids: ['asset-1'],
        token,
        source: UtilityActivityTool.LargeFiles,
      });

      expect(mocks.trash.addUtilityActivity).toHaveBeenCalledWith(
        expect.objectContaining({ action: UtilityActivityAction.Restore }),
      );
    });

    it('records nothing for a change made elsewhere, or for a permanent delete', async () => {
      applyAgainst(moved);
      const token = trashReviewToken('user-id', TrashReviewAction.Trash, moved);
      await sut.apply(authStub.user1, { action: TrashReviewAction.Trash, ids: ['asset-1'], token });

      const trashed = [scopeRow('asset-1')];
      applyAgainst(trashed);
      await sut.apply(authStub.user1, {
        action: TrashReviewAction.Delete,
        ids: ['asset-1'],
        token: trashReviewToken('user-id', TrashReviewAction.Delete, trashed),
        source: UtilityActivityTool.LargeFiles,
      });

      expect(mocks.trash.addUtilityActivity).not.toHaveBeenCalled();
    });

    it('never fails the change when the history cannot be written', async () => {
      applyAgainst(moved);
      mocks.trash.addUtilityActivity.mockRejectedValue(new Error('down'));
      const token = trashReviewToken('user-id', TrashReviewAction.Trash, moved);

      await expect(
        sut.apply(authStub.user1, {
          action: TrashReviewAction.Trash,
          ids: ['asset-1'],
          token,
          source: UtilityActivityTool.LargeFiles,
        }),
      ).resolves.toEqual({ count: 1 });
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Utility activity not recorded'));
    });

    it('names only the items this session may still see', async () => {
      mocks.trash.getUtilityActivity.mockResolvedValue([
        {
          id: 'entry-1',
          action: UtilityActivityAction.Trash,
          createdAt: new Date('2026-09-25T12:00:00.000Z'),
          items: [
            { assetId: 'asset-1', fileName: 'Lake.mov', bytes: 4000 },
            { assetId: 'asset-locked', fileName: 'Private.mov', bytes: 9000 },
          ],
        },
      ]);
      mocks.trash.getVisibleIds.mockResolvedValue(new Set(['asset-1']));

      await expect(sut.getUtilityActivity(authStub.user1, { tool: UtilityActivityTool.LargeFiles })).resolves.toEqual({
        entries: [
          {
            id: 'entry-1',
            action: UtilityActivityAction.Trash,
            createdAt: '2026-09-25T12:00:00.000Z',
            itemCount: 1,
            bytes: 4000,
            items: [{ assetId: 'asset-1', fileName: 'Lake.mov', bytes: 4000 }],
            unavailableCount: 1,
          },
        ],
      });
      expect(mocks.trash.getVisibleIds).toHaveBeenCalledWith(
        'user-id',
        ['asset-1', 'asset-locked'],
        expect.not.objectContaining({ lockedOwnerId: 'user-id' }),
      );
    });
  });

  describe('apply', () => {
    const reviewed = [scopeRow('asset-1'), scopeRow('asset-2')];
    const token = trashReviewToken('user-id', TrashReviewAction.Empty, reviewed);

    it('should apply the reviewed set and queue the removal of its files', async () => {
      applyAgainst(reviewed);

      await expect(sut.apply(authStub.user1, { action: TrashReviewAction.Empty, token })).resolves.toEqual({
        count: 2,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetDeleteAll', {
        assetIds: ['asset-1', 'asset-2'],
        userId: 'user-id',
      });
    });

    it('should refuse when an item was added to the trash after the review', async () => {
      applyAgainst([...reviewed, scopeRow('asset-3')]);

      await expect(sut.apply(authStub.user1, { action: TrashReviewAction.Empty, token })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should refuse when an item was restored elsewhere after the review', async () => {
      applyAgainst([scopeRow('asset-1')]);

      await expect(sut.apply(authStub.user1, { action: TrashReviewAction.Empty, token })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('should refuse when an item was locked after the review', async () => {
      applyAgainst([scopeRow('asset-1'), scopeRow('asset-2', { isLocked: true })]);

      await expect(sut.apply(authStub.user1, { action: TrashReviewAction.Empty, token })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('should refuse a token reviewed for another action', async () => {
      applyAgainst(reviewed);

      await expect(sut.apply(authStub.user1, { action: TrashReviewAction.RestoreAll, token })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('should refuse when a chosen item is missing from the set', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1', 'asset-2']));
      const chosenToken = trashReviewToken('user-id', TrashReviewAction.Delete, [scopeRow('asset-1')]);
      applyAgainst([scopeRow('asset-1')]);

      await expect(
        sut.apply(authStub.user1, {
          action: TrashReviewAction.Delete,
          ids: ['asset-1', 'asset-2'],
          token: chosenToken,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('should move reviewed library items to the trash', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      const active = [scopeRow('asset-1', { status: AssetStatus.Active, deletedAt: null })];
      applyAgainst(active);

      await expect(
        sut.apply(authStub.user1, {
          action: TrashReviewAction.Trash,
          ids: ['asset-1'],
          token: trashReviewToken('user-id', TrashReviewAction.Trash, active),
        }),
      ).resolves.toEqual({ count: 1 });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetTrashAll', { assetIds: ['asset-1'], userId: 'user-id' });
    });

    it('should restore chosen items', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      applyAgainst([scopeRow('asset-1')]);

      await expect(
        sut.apply(authStub.user1, {
          action: TrashReviewAction.Restore,
          ids: ['asset-1'],
          token: trashReviewToken('user-id', TrashReviewAction.Restore, [scopeRow('asset-1')]),
        }),
      ).resolves.toEqual({ count: 1 });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetRestoreAll', { assetIds: ['asset-1'], userId: 'user-id' });
    });
  });

  describe('restoring and emptying trashed assets', () =>
    registerTrashMutationSpecs(() => ({ service: sut, deps: mocks })));
  describe('background trash deletion jobs', () => registerTrashJobSpecs(() => ({ service: sut, deps: mocks })));
}
function registerTrashMutationSpecs(getCtx: () => { service: TrashSvc; deps: ServiceMocks }) {
  it('rejects batch restore when owner access is missing', specCase_3);
  async function specCase_3() {
    const { service } = getCtx();
    await expect(service.restoreAssets(authStub.user1, { ids: ['asset-1'] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  }
  it('returns count zero without checking ownership for an empty id list', specCase_4);
  async function specCase_4() {
    const { service, deps } = getCtx();
    const res = await service.restoreAssets(authStub.user1, { ids: [] });
    expect(res).toEqual({ count: 0 });
    expect(deps.access.asset.checkOwnerAccess).not.toHaveBeenCalled();
  }
  it('restores authorized ids and broadcasts AssetRestoreAll without queuing extra jobs', specCase_2);
  async function specCase_2() {
    const { service, deps } = getCtx();
    const targetIds = ['asset1', 'asset2'];
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(targetIds));
    deps.trash.restoreAll.mockResolvedValue(targetIds);

    const res = await service.restoreAssets(authStub.user1, { ids: targetIds });
    expect(res).toEqual({ count: 2 });
    expect(deps.trash.restoreAll).toHaveBeenCalledWith(targetIds, authStub.user1, expect.any(Function));
    expect(deps.event.emit).toHaveBeenCalledWith('AssetRestoreAll', { assetIds: targetIds, userId: 'user-id' });
    expect(deps.job.queue).not.toHaveBeenCalled();
  }
  it('reports only assets still present in trash during stale batch restores', specCase_5);
  async function specCase_5() {
    const { service, deps } = getCtx();
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset1', 'asset2']));
    deps.trash.restoreAll.mockResolvedValue(['asset2']);
    const res = await service.restoreAssets(authStub.user1, { ids: ['asset1', 'asset2'] });
    expect(res).toEqual({ count: 1 });
    expect(deps.event.emit).toHaveBeenCalledWith('AssetRestoreAll', { assetIds: ['asset2'], userId: 'user-id' });
  }
  it('omits AssetRestoreAll when no requested ids were restored', specCase_6);
  async function specCase_6() {
    const { service, deps } = getCtx();
    deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset1']));
    deps.trash.restoreAll.mockResolvedValue([]);
    const res = await service.restoreAssets(authStub.user1, { ids: ['asset1'] });
    expect(res).toEqual({ count: 0 });
    expect(deps.event.emit).not.toHaveBeenCalled();
  }
  it('returns zero without emitting when restoring an empty trash', specCase_7);
  async function specCase_7() {
    const { service, deps } = getCtx();
    deps.trash.applyReviewed.mockResolvedValue([]);
    const res = await service.restore(authStub.user1);
    expect(res).toEqual({ count: 0 });
    expect(deps.trash.applyReviewed).toHaveBeenCalledWith(
      'user-id',
      TrashReviewAction.RestoreAll,
      undefined,
      { privacy: {} },
      expect.any(Function),
      authStub.user1,
      expect.any(Function),
    );
    expect(deps.event.emit).not.toHaveBeenCalled();
  }
  it('restores all trashed items and emits AssetRestoreAll', specCase_8);
  async function specCase_8() {
    const { service, deps } = getCtx();
    deps.trash.applyReviewed.mockResolvedValue(['asset-1']);
    const res = await service.restore(authStub.user1);
    expect(res).toEqual({ count: 1 });
    expect(deps.event.emit).toHaveBeenCalledWith('AssetRestoreAll', { assetIds: ['asset-1'], userId: 'user-id' });
  }
  it('returns zero without side effects when emptying an already-empty trash', specCase_9);
  async function specCase_9() {
    const { service, deps } = getCtx();
    deps.trash.applyReviewed.mockResolvedValue([]);
    const res = await service.empty(authStub.user1);
    expect(res).toEqual({ count: 0 });
    expect(deps.event.emit).not.toHaveBeenCalled();
    expect(deps.job.queue).not.toHaveBeenCalled();
  }
  it('empties trash via applyReviewed and emits AssetDeleteAll', specCase_10);
  async function specCase_10() {
    const { service, deps } = getCtx();
    deps.trash.applyReviewed.mockResolvedValue(['asset-1']);
    const res = await service.empty(authStub.user1);
    expect(res).toEqual({ count: 1 });
    expect(deps.trash.applyReviewed).toHaveBeenCalledWith(
      'user-id',
      TrashReviewAction.Empty,
      undefined,
      { privacy: {} },
      expect.any(Function),
    );
    expect(deps.event.emit).toHaveBeenCalledWith('AssetDeleteAll', { assetIds: ['asset-1'], userId: 'user-id' });
  }
}
function registerTrashJobSpecs(getCtx: () => { service: TrashSvc; deps: ServiceMocks }) {
  it('queues AssetEmptyTrash when onAssetsDelete fires', specCase_11);
  async function specCase_11() {
    const { service, deps } = getCtx();
    await expect(service.onAssetsDelete()).resolves.toBeUndefined();
    expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.AssetEmptyTrash, data: {} });
  }
  it('streams deleted asset ids and queues AssetDelete jobs with deleteOnDisk', specCase_12);
  async function specCase_12() {
    const { service, deps } = getCtx();
    deps.trash.getDeletedIds.mockReturnValue(streamAssetIds(1));
    await expect(service.handleEmptyTrash()).resolves.toEqual(JobStatus.Success);
    expect(deps.job.queueAll).toHaveBeenCalledWith([
      { name: JobName.AssetDelete, data: { id: 'asset-1', deleteOnDisk: true } },
    ]);
  }
}
async function* streamAssetIds(total: number): AsyncIterableIterator<{ id: string }> {
  for (let idx = 1; idx <= total; idx += 1) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    yield { id: `asset-${idx}` };
  }
}
