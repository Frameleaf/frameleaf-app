import {
  DuplicateDecisionKind,
  DuplicateGroupKind,
  getDuplicateReview,
  getDuplicateReviewSummary,
  MediaOperationBulkAction,
  MediaOperationStatus,
  type DuplicateDecisionHistoryDto,
  type MediaOperationDetailDto,
  type MediaOperationDto,
} from '@frameleaf/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewGroup } from '$lib/frameleaf/duplicate-review';
import {
  DUPLICATE_REVIEW_PAGE,
  DuplicateReviewSession,
  readDuplicateReview,
  type DuplicateReviewGateway,
} from '$lib/frameleaf/duplicate-review-session.svelte';
import { newRequestId } from '$lib/frameleaf/request-id';

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getDuplicateReview: vi.fn(),
  getDuplicateReviewSummary: vi.fn(),
}));

const group = (id: string, members: string[]): ReviewGroup => ({
  duplicateId: id,
  assets: members.map((assetId) => ({ id: assetId, originalFileName: `${assetId}.jpg` })) as ReviewGroup['assets'],
  suggestedKeepAssetIds: [members[0]],
  kind: DuplicateGroupKind.Duplicates,
  editable: true,
  blockedReason: null,
  hiddenMemberCount: 0,
  totalBytes: 0,
  qualities: [],
  albums: [],
  lookAlike: false,
});

const emptyHistory = (): DuplicateDecisionHistoryDto => ({ recent: [], active: [] });

const detail = (overrides: Partial<MediaOperationDetailDto>) =>
  ({
    status: MediaOperationStatus.Rendering,
    processedUnits: '0',
    bulkItems: [],
    bulkRetryPending: [],
    bulk: { retried: 0, itemsTruncated: false },
    ...overrides,
  }) as unknown as MediaOperationDetailDto;

describe('the duplicate review session', () => {
  let gateway: { [K in keyof DuplicateReviewGateway]: ReturnType<typeof vi.fn> };
  let session: DuplicateReviewSession;
  const lake = group('lake', ['a', 'b']);
  const forest = group('forest', ['c', 'd']);

  beforeEach(() => {
    vi.useFakeTimers();
    gateway = {
      getPage: vi.fn().mockResolvedValue([forest]),
      getFigures: vi.fn().mockResolvedValue(null),
      getHistory: vi.fn().mockResolvedValue(emptyHistory()),
      submit: vi.fn().mockResolvedValue({ id: 'job-1' } as MediaOperationDto),
      getOperation: vi.fn(),
    };
    session = new DuplicateReviewSession(
      { groups: [lake, forest], figures: null, history: emptyHistory() },
      { gateway: gateway as unknown as DuplicateReviewGateway, pollMs: 1000 },
    );
  });

  afterEach(() => {
    session.destroy();
    vi.useRealTimers();
  });

  const lakeDecision = {
    duplicateId: 'lake',
    decision: DuplicateDecisionKind.KeepAll,
    memberIds: ['a', 'b'],
    keepAssetIds: [],
  };

  it('puts a loader on a decided group at once and submits one durable job', async () => {
    const pending = session.decide([lakeDecision]);
    expect(session.progress.get('lake')).toEqual({ state: 'pending' });
    await pending;

    expect(gateway.submit).toHaveBeenCalledWith(
      MediaOperationBulkAction.ResolveDuplicates,
      [lakeDecision],
      expect.any(String),
    );
    expect(session.tracking).toBe(1);
  });

  it.each([
    [MediaOperationStatus.Completed, undefined],
    [MediaOperationStatus.Failed, 'frameleaf_bulk_reason_failed'],
  ])('settles a job that ended %s with the reason %s (FL-2089)', async (status, reasonKey) => {
    const onSettled = vi.fn();
    session.destroy();
    session = new DuplicateReviewSession(
      { groups: [lake, forest], figures: null, history: emptyHistory() },
      { gateway: gateway as unknown as DuplicateReviewGateway, pollMs: 1000, onSettled },
    );
    await session.decide([lakeDecision]);
    gateway.getOperation.mockResolvedValue(detail({ status, processedUnits: '2' }));
    await vi.advanceTimersByTimeAsync(1000);

    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ reasonKey }));
  });

  it('takes the loader off again when the job could not be submitted', async () => {
    gateway.submit.mockRejectedValue(new Error('offline'));

    await expect(session.decide([lakeDecision])).rejects.toThrow('offline');

    expect(session.progress.has('lake')).toBe(false);
  });

  it('follows the job and, when it is done, drops the decided group without reading the review again (FL-1795)', async () => {
    await session.decide([lakeDecision]);
    gateway.getOperation.mockResolvedValue(detail({ status: MediaOperationStatus.Completed, processedUnits: '2' }));

    await session.poll();

    expect(gateway.getPage).not.toHaveBeenCalled();
    // the undo it now offers comes from the history, which is read again
    expect(gateway.getHistory).toHaveBeenCalledTimes(1);
    expect(session.groups.map(({ duplicateId }) => duplicateId)).toEqual(['forest']);
    expect(session.progress.has('lake')).toBe(false);
    expect(session.tracking).toBe(0);
    // decided in this visit: still counted, and still listed under "All results"
    expect(session.reviewed.has('lake')).toBe(true);
    expect(session.allGroups.map(({ duplicateId }) => duplicateId)).toEqual(['forest', 'lake']);
  });

  it('never starts following again once the page is gone', async () => {
    await session.decide([lakeDecision]);
    let answer: (detail: MediaOperationDetailDto) => void = () => {};
    gateway.getOperation.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const polling = session.poll();
    session.destroy();
    answer(detail({ status: MediaOperationStatus.Completed, processedUnits: '2' }));
    await polling;

    expect(gateway.getPage).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows why a group was not decided, and leaves it in the review', async () => {
    await session.decide([lakeDecision]);
    gateway.getPage.mockResolvedValue([lake, forest]);
    gateway.getOperation.mockResolvedValue(
      detail({
        status: MediaOperationStatus.Completed,
        processedUnits: '2',
        bulkItems: [
          { id: 'a', status: 'skipped', reasonKey: 'frameleaf_bulk_reason_group_changed' },
          { id: 'b', status: 'skipped', reasonKey: 'frameleaf_bulk_reason_group_changed' },
        ] as MediaOperationDetailDto['bulkItems'],
      }),
    );

    await session.poll();

    expect(session.progress.get('lake')).toEqual({
      state: 'failed',
      reasonKey: 'frameleaf_bulk_reason_group_changed',
    });
    // a group that failed may have lost some of its photos: the review is read again (FL-1795 review)
    expect(gateway.getPage).toHaveBeenCalledTimes(1);
  });

  it('reads the review again after an undo, which brings groups back (FL-1795)', async () => {
    gateway.submit.mockResolvedValue({ id: 'undo-1' } as MediaOperationDto);
    gateway.getPage.mockResolvedValue([lake, forest]);
    const batch = {
      operationId: 'job-1',
      createdAt: '2026-09-23T10:00:00.000Z',
      undoable: true,
      automatic: false,
      groups: [
        {
          decisionId: 'decision-1',
          duplicateId: 'lake',
          decision: DuplicateDecisionKind.KeepAll,
          memberIds: ['a', 'b'],
          keepAssetIds: ['a', 'b'],
          trashAssetIds: [],
          applied: true,
          undone: false,
          undoing: false,
        },
      ],
    };
    const afterUndo = new DuplicateReviewSession(
      { groups: [forest], figures: null, history: { active: [], recent: [batch] } },
      { gateway: gateway as unknown as DuplicateReviewGateway, pollMs: 1000 },
    );
    await afterUndo.undo();
    gateway.getOperation.mockResolvedValue(detail({ status: MediaOperationStatus.Completed, processedUnits: '2' }));

    await afterUndo.poll();

    expect(gateway.getPage).toHaveBeenCalledTimes(1);
    expect(afterUndo.groups.map(({ duplicateId }) => duplicateId)).toEqual(['lake', 'forest']);
    expect(afterUndo.undoing).toBe(false);
    afterUndo.destroy();
  });

  it('reads the review again when a finished job does not say what became of a group (FL-1795 review)', async () => {
    await session.decide([lakeDecision]);
    gateway.getPage.mockResolvedValue([forest]);
    // cancelled before it reached the group: neither done, failed nor pending
    gateway.getOperation.mockResolvedValue(detail({ status: MediaOperationStatus.Cancelled, processedUnits: '0' }));

    await session.poll();

    expect(gateway.getPage).toHaveBeenCalledTimes(1);
    expect(session.groups.map(({ duplicateId }) => duplicateId)).toEqual(['forest']);
  });

  it('reads the review again on the next finished job when the first re-read failed (FL-1795 review)', async () => {
    gateway.submit.mockResolvedValueOnce({ id: 'job-1' } as MediaOperationDto);
    gateway.submit.mockResolvedValueOnce({ id: 'job-2' } as MediaOperationDto);
    await session.decide([lakeDecision]);
    gateway.getPage.mockRejectedValueOnce(new Error('offline'));
    gateway.getOperation.mockResolvedValue(detail({ status: MediaOperationStatus.Cancelled, processedUnits: '0' }));
    await session.poll();
    expect(gateway.getPage).toHaveBeenCalledTimes(1);

    await session.decide([{ ...lakeDecision, duplicateId: 'forest', memberIds: ['c', 'd'] }]);
    gateway.getOperation.mockResolvedValue(detail({ status: MediaOperationStatus.Completed, processedUnits: '2' }));
    gateway.getPage.mockResolvedValue([lake]);
    await session.poll();

    expect(gateway.getPage).toHaveBeenCalledTimes(2);
  });

  it('keeps loaders on the groups of a job still running after a reload', () => {
    const resumed = new DuplicateReviewSession(
      {
        groups: [lake, forest],
        figures: null,
        history: {
          recent: [],
          active: [
            {
              operationId: 'job-9',
              action: MediaOperationBulkAction.ResolveDuplicates,
              groups: [{ duplicateId: 'forest', memberIds: ['c', 'd'] }],
            },
          ],
        },
      },
      { gateway: gateway as unknown as DuplicateReviewGateway },
    );

    expect(resumed.progress.get('forest')).toEqual({ state: 'pending' });
    expect(resumed.tracking).toBe(1);
    resumed.destroy();
  });

  it('undoes the newest undoable decision job and stops offering it while the undo runs', async () => {
    const withHistory = new DuplicateReviewSession(
      {
        groups: [forest],
        figures: null,
        history: {
          active: [],
          recent: [
            {
              operationId: 'job-1',
              createdAt: '2026-09-23T10:00:00.000Z',
              undoable: true,
              automatic: false,
              groups: [
                {
                  decisionId: 'decision-1',
                  duplicateId: 'lake',
                  decision: DuplicateDecisionKind.KeepAll,
                  memberIds: ['a', 'b'],
                  keepAssetIds: ['a', 'b'],
                  trashAssetIds: [],
                  applied: true,
                  undone: false,
                  undoing: false,
                },
              ],
            },
          ],
        },
      },
      { gateway: gateway as unknown as DuplicateReviewGateway },
    );

    expect(await withHistory.undo()).toBe(true);

    expect(gateway.submit).toHaveBeenCalledWith(
      MediaOperationBulkAction.UndoDuplicates,
      [expect.objectContaining({ duplicateId: 'lake', decisionId: 'decision-1' })],
      expect.any(String),
    );
    expect(withHistory.undoable).toHaveLength(0);
    expect(withHistory.undoing).toBe(true);
    expect(await withHistory.undo()).toBe(false);
    withHistory.destroy();
  });

  it('makes a v4 idempotency key even where randomUUID is unavailable', () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    try {
      expect(newRequestId()).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
    }
  });
});

describe('reading the review a page at a time (FL-1907)', () => {
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => group(`g${String(from + index).padStart(4, '0')}`, ['a', 'b']));
  const figures = {
    same: { groups: DUPLICATE_REVIEW_PAGE + 3, editable: DUPLICATE_REVIEW_PAGE + 3 },
    alike: { groups: 0, editable: 0 },
    bestGroups: DUPLICATE_REVIEW_PAGE + 3,
    bestCopies: DUPLICATE_REVIEW_PAGE + 3,
    bestBytes: 0,
  };
  const gatewayFor = () => ({
    getPage: vi.fn(),
    getFigures: vi.fn().mockResolvedValue(figures),
    getHistory: vi.fn().mockResolvedValue(emptyHistory()),
    submit: vi.fn(),
    getOperation: vi.fn(),
  });

  it('reads the first page and the figures over every group together', async () => {
    vi.mocked(getDuplicateReview).mockResolvedValueOnce([group('lake', ['a', 'b'])]);
    vi.mocked(getDuplicateReviewSummary).mockResolvedValueOnce(figures);

    await expect(readDuplicateReview()).resolves.toEqual({
      groups: [expect.objectContaining({ duplicateId: 'lake' })],
      figures,
    });
    expect(getDuplicateReview).toHaveBeenCalledExactlyOnceWith({ take: DUPLICATE_REVIEW_PAGE, after: undefined });
  });

  it('counts the pages still to come from the figures, and reads them as asked', async () => {
    const gateway = gatewayFor();
    const first = page(0, DUPLICATE_REVIEW_PAGE);
    const session = new DuplicateReviewSession(
      { groups: first, figures, history: emptyHistory() },
      { gateway: gateway as unknown as DuplicateReviewGateway },
    );
    expect(session.complete).toBe(false);
    expect(session.remaining.same).toEqual({ groups: 3, editable: 3 });
    expect(session.remaining.bestCopies).toBe(3);

    gateway.getPage.mockResolvedValueOnce(page(DUPLICATE_REVIEW_PAGE, 3));
    await Promise.all([session.loadMore(), session.loadMore()]);
    expect(gateway.getPage).toHaveBeenCalledExactlyOnceWith(first.at(-1)!.duplicateId);
    expect(session.groups).toHaveLength(DUPLICATE_REVIEW_PAGE + 3);
    expect(session.complete).toBe(true);
    expect(session.remaining.same).toEqual({ groups: 0, editable: 0 });
    session.destroy();
  });

  it('reads every page when the figures could not be read', async () => {
    const gateway = gatewayFor();
    gateway.getPage.mockResolvedValueOnce(page(DUPLICATE_REVIEW_PAGE, 1));
    const session = new DuplicateReviewSession(
      { groups: page(0, DUPLICATE_REVIEW_PAGE), figures: null, history: emptyHistory() },
      { gateway: gateway as unknown as DuplicateReviewGateway },
    );
    await vi.waitFor(() => expect(session.complete).toBe(true));
    expect(session.groups).toHaveLength(DUPLICATE_REVIEW_PAGE + 1);
    session.destroy();
  });

  it('reads every page when a fresh read could not read the figures', async () => {
    const gateway = gatewayFor();
    const session = new DuplicateReviewSession(
      { groups: page(0, 2), figures, history: emptyHistory() },
      { gateway: gateway as unknown as DuplicateReviewGateway },
    );
    expect(session.complete).toBe(true);
    gateway.getFigures.mockResolvedValueOnce(null);
    gateway.getPage
      .mockResolvedValueOnce(page(0, DUPLICATE_REVIEW_PAGE))
      .mockResolvedValueOnce(page(DUPLICATE_REVIEW_PAGE, 1));
    await session.refresh();
    await vi.waitFor(() => expect(session.complete).toBe(true));
    expect(session.groups).toHaveLength(DUPLICATE_REVIEW_PAGE + 1);
    session.destroy();
  });

  it('reads as many pages again as it had read, and drops a page asked for before', async () => {
    const gateway = gatewayFor();
    const session = new DuplicateReviewSession(
      { groups: page(0, DUPLICATE_REVIEW_PAGE), figures, history: emptyHistory() },
      { gateway: gateway as unknown as DuplicateReviewGateway },
    );
    gateway.getPage.mockResolvedValueOnce(page(DUPLICATE_REVIEW_PAGE, DUPLICATE_REVIEW_PAGE));
    await session.loadMore();

    let late: (groups: ReviewGroup[]) => void = () => {};
    gateway.getPage.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    const more = session.loadMore();
    gateway.getPage
      .mockResolvedValueOnce(page(0, DUPLICATE_REVIEW_PAGE))
      .mockResolvedValueOnce(page(DUPLICATE_REVIEW_PAGE, 2));
    await session.refresh();
    late(page(DUPLICATE_REVIEW_PAGE * 2, 5));
    await more;

    expect(session.groups).toHaveLength(DUPLICATE_REVIEW_PAGE + 2);
    expect(session.complete).toBe(true);
    session.destroy();
  });
});
