import { ArchiveOperationScope, type ArchiveOperationResponseDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveGateway } from '$lib/frameleaf/archive-operations';
import { BulkController } from '$lib/frameleaf/bulk-controller.svelte';
import { DURABLE_BULK_THRESHOLD, type BulkGateway } from '$lib/frameleaf/bulk-operations';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import {
  createLibrarySession,
  reduceLibrarySession,
  type LibrarySession,
  type LibrarySessionAction,
} from '$lib/frameleaf/library-session';
import { ensureLockedPin, mayAddToAlbums, withUnlockedSession } from '$lib/frameleaf/locked-access';

const translate = vi.hoisted(() => vi.fn((key: string) => key));
// The rest of the module stays real: the date helper's stores load through it (FL-1805).
vi.mock('$lib/utils/i18n', async (original) => ({
  ...(await original<typeof import('$lib/utils/i18n')>()),
  getFormatter: () => Promise.resolve(translate),
}));
vi.mock('$lib/utils/asset-utils', () => ({ downloadArchive: vi.fn() }));
vi.mock('$lib/frameleaf/locked-access', () => ({
  ensureLockedPin: vi.fn().mockResolvedValue(true),
  mayAddToAlbums: vi.fn().mockResolvedValue(true),
  withUnlockedSession: vi.fn((work: () => Promise<unknown>) => work().then(() => true)),
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn(), getServerErrorMessage: vi.fn() }));
vi.mock('@frameleaf/ui', () => ({ toastManager: { primary: vi.fn(), danger: vi.fn(), warning: vi.fn() } }));
// an HTTP refusal, as the generated SDK reports one
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  isHttpError: (error: unknown) => error instanceof Error && 'status' in error,
}));
vi.mock('$lib/frameleaf/activity-session.svelte', () => ({ activitySession: { refresh: vi.fn() } }));

// FL-48: a structured search pages by cursor, so the next page is announced as `nextCursor`
const page = (ids: string[], nextPage: string | null, total = ids.length) => ({
  albums: { items: [], count: 0, total: 0, facets: [], nextPage: null, nextCursor: null },
  assets: { items: ids.map((id) => ({ id })), count: ids.length, total, facets: [], nextPage, nextCursor: nextPage },
});

describe('the bulk controller', () => {
  let session: LibrarySession;
  let api: BulkGateway;
  let controller: BulkController;
  const queued = vi.fn();
  const tracker = { track: vi.fn() };
  let archive: { [K in keyof ArchiveGateway]: ReturnType<typeof vi.fn> };

  const operationOf = (overrides: Partial<ArchiveOperationResponseDto> = {}): ArchiveOperationResponseDto => ({
    id: 'op-1',
    scope: ArchiveOperationScope.SelectedOwnedAssets,
    requestKey: '6f1c1b0e-8d7a-4c2e-9b1a-0d3e5f7a9b2c',
    count: 2,
    prepared: false,
    expiresAt: null,
    createdAt: new Date().toISOString(),
    archiveJobId: 'archive-job',
    undoJobId: null,
    pending: 2,
    archived: 0,
    skipped: 0,
    undone: 0,
    conflict: 0,
    undoable: true,
    currentSession: true,
    ...overrides,
  });

  const dispatch = vi.fn((action: LibrarySessionAction) => {
    session = reduceLibrarySession(session, action);
  });

  beforeEach(() => {
    session = createLibrarySession();
    dispatch.mockClear();
    api = {
      updateAssets: vi.fn().mockResolvedValue(undefined),
      deleteAssets: vi.fn().mockResolvedValue(undefined),
      restoreAssets: vi.fn().mockResolvedValue(undefined),
      searchAssets: vi.fn().mockResolvedValue(page(['a', 'b'], null, 2)),
      searchAssetStatistics: vi.fn().mockResolvedValue({ total: 2 }),
      createBulkMediaOperation: vi.fn().mockResolvedValue({ id: 'job-1' }),
      upsertTags: vi.fn().mockResolvedValue([]),
    } as unknown as BulkGateway;
    queued.mockClear();
    tracker.track.mockClear();
    archive = {
      createArchiveOperation: vi.fn().mockResolvedValue(operationOf()),
      prepareArchiveOperation: vi.fn(),
      confirmArchiveOperation: vi.fn(),
      undoArchiveOperation: vi.fn().mockResolvedValue(operationOf({ undoJobId: 'undo-job', undoable: false })),
      getArchiveOperations: vi.fn().mockResolvedValue([]),
    };
    controller = new BulkController({ dispatch, gateway: api, queued, tracker, archive: archive as never });
  });

  it('tells the page which items an immediate action changed, so it can show the change at once', async () => {
    const applied = vi.fn();
    controller = new BulkController({ dispatch, gateway: api, queued, tracker, applied, archive: archive as never });
    await controller.run('favorite', ['a', 'b']);
    expect(applied).toHaveBeenCalledWith('favorite', ['a', 'b'], undefined);
    // A favorite leaves nothing: the page decides what an item's new state takes out of its view.
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mutated' }));
  });

  it.each([
    ['edit_family_too_large', 'frameleaf_bulk_reason_stack_too_large'],
    ['Not found or no asset.update access', 'Not found or no asset.update access'],
  ])('shows why a stack was refused in the toast: %s', async (refusal, reason) => {
    vi.mocked(toastManager.danger).mockClear();
    api.createStack = vi.fn().mockRejectedValue(new Error(refusal));
    await controller.run('stack', ['a', 'b']);
    expect(toastManager.danger).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
  });

  it('keeps the selection after adding items to an album, just like other non-removing actions', async () => {
    session = reduceLibrarySession(session, { type: 'selection', ids: ['a', 'b', 'c', 'other'] });
    api.addAssetsToAlbum = vi.fn().mockResolvedValue([
      { id: 'a', success: true },
      { id: 'b', success: true },
      { id: 'c', success: false, error: 'no_permission' },
    ]);
    await controller.run('add-to-album', ['a', 'b', 'c'], { albumId: 'album-1' });
    expect(session.selection).toEqual(['a', 'b', 'c', 'other']);

    // A favorite also keeps the selection, so the next action can use it.
    await controller.run('favorite', ['a', 'b', 'c', 'other']);
    expect(session.selection).toEqual(['a', 'b', 'c', 'other']);
  });

  it.each([
    [{ albumId: 'one' }, false, 'assets_added_to_album_count', { count: 2 }],
    [{ albumId: 'one' }, true, 'assets_were_part_of_album_count', { count: 2 }],
    [{ albumIds: ['one', 'two'] }, false, 'assets_added_to_albums_count', { assetTotal: 2, albumTotal: 2 }],
    [{ albumIds: ['one', 'two'] }, true, 'assets_were_part_of_albums_count', { count: 2 }],
  ])('confirms an add to %o when items were already there (all of them: %s)', async (payload, all, key, values) => {
    vi.mocked(toastManager.danger).mockClear();
    vi.mocked(toastManager.primary).mockClear();
    translate.mockClear();
    session = reduceLibrarySession(session, { type: 'selection', ids: ['a', 'b'] });
    api.addAssetsToAlbum = vi
      .fn()
      .mockResolvedValue([
        all ? { id: 'a', success: false, error: 'duplicate' } : { id: 'a', success: true },
        { id: 'b', success: false, error: 'duplicate' },
      ]);
    await controller.run('add-to-album', ['a', 'b'], payload);
    expect(toastManager.danger).not.toHaveBeenCalled();
    expect(toastManager.primary).toHaveBeenCalledOnce();
    expect(translate).toHaveBeenCalledWith(key, { values });
    expect(session.selection).toEqual(['a', 'b']);
  });

  // FL-2107: nothing can open Locked without a PIN, so nothing goes in before there is one
  it('locks nothing, and queues nothing, when the person will not set a PIN', async () => {
    vi.mocked(ensureLockedPin).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    api.lockAssets = vi.fn().mockResolvedValue(undefined);
    await expect(controller.run('mark-sensitive', ['a'])).resolves.toBeNull();
    await controller.runMatching('mark-sensitive', { filter: {} } as never);
    expect(api.lockAssets).not.toHaveBeenCalled();
    expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
  });

  it('waits for the PIN before it locks: the prompt loads only when it is needed', async () => {
    let answer!: (hasPin: boolean) => void;
    vi.mocked(ensureLockedPin).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    api.lockAssets = vi.fn().mockResolvedValue(undefined);
    const run = controller.run('mark-sensitive', ['a']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ensureLockedPin).toHaveBeenCalled();
    expect(api.lockAssets).not.toHaveBeenCalled();
    answer(true);
    await run;
    expect(api.lockAssets).toHaveBeenCalled();
  });

  it('adds nothing to a locked album when the person will not set a PIN', async () => {
    vi.mocked(mayAddToAlbums).mockResolvedValueOnce(false);
    api.addAssetsToAlbum = vi.fn();
    await expect(controller.run('add-to-album', ['a'], { albumId: 'locked' })).resolves.toBeNull();
    expect(mayAddToAlbums).toHaveBeenCalledWith(['locked']);
    expect(api.addAssetsToAlbum).not.toHaveBeenCalled();
  });

  it('offers Undo for a lock, which asks for the PIN before it takes the photos back out', async () => {
    api.lockAssets = vi.fn().mockResolvedValue(undefined);
    api.unlockAssets = vi.fn().mockResolvedValue(undefined);
    const context = () => ({ stateById: { a: { isLocked: false }, b: { isLocked: true } } });
    controller = new BulkController({ dispatch, gateway: api, queued, tracker, archive: archive as never, context });
    await controller.run('mark-sensitive', ['a', 'b']);

    vi.mocked(withUnlockedSession).mockResolvedValueOnce(false);
    await controller.undo!.run();
    expect(api.unlockAssets).not.toHaveBeenCalled();

    await controller.run('mark-sensitive', ['a', 'b']);
    await controller.undo!.run();
    expect(api.unlockAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a'] } });
  });

  describe('removing the lock as a server job, which has no Undo (FL-2545)', () => {
    const many = Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `asset-${index}`);

    beforeEach(() => {
      vi.mocked(confirmFrameleaf).mockReset();
      translate.mockClear();
    });

    it.each([true, false])('asks with the exact count for a large selection: %s', async (answer) => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(answer);
      await controller.run('unmark-sensitive', many);
      expect(confirmFrameleaf).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ danger: true }));
      expect(translate).toHaveBeenCalledWith('frameleaf_bulk_remove_lock_confirm_title', {
        values: { count: many.length },
      });
      expect(api.createBulkMediaOperation).toHaveBeenCalledTimes(answer ? 1 : 0);
    });

    it.each([true, false])('asks for everything matching, however few: %s', async (answer) => {
      vi.mocked(confirmFrameleaf).mockResolvedValue(answer);
      await controller.runMatching('unmark-sensitive', session.state);
      expect(translate).toHaveBeenCalledWith('frameleaf_bulk_remove_lock_confirm_title', { values: { count: 2 } });
      expect(api.createBulkMediaOperation).toHaveBeenCalledTimes(answer ? 1 : 0);
      expect(session.operations).toEqual([]);
    });

    it('asks nothing for a small selection, which offers Undo', async () => {
      api.unlockAssets = vi.fn().mockResolvedValue([{ id: 'a', success: true }]);
      await controller.run('unmark-sensitive', ['a']);
      expect(confirmFrameleaf).not.toHaveBeenCalled();
      expect(controller.undo).not.toBeNull();
    });

    it('asks nothing for another large action', async () => {
      await controller.run('favorite', many);
      expect(confirmFrameleaf).not.toHaveBeenCalled();
      expect(api.createBulkMediaOperation).toHaveBeenCalledOnce();
    });
  });

  it('counts as trashed only what did not stay in Boards (FL-2126)', async () => {
    vi.mocked(api.deleteAssets).mockResolvedValueOnce({ keptInBoards: ['b'] } as never);
    await controller.run('delete', ['a', 'b']);
    expect(translate).toHaveBeenCalledWith('frameleaf_bulk_trash_done', { values: { count: 1 } });
    expect(translate).toHaveBeenCalledWith('frameleaf_boards_kept_count', { values: { count: 1 } });
  });

  it('offers restore as the undo for a trashed selection and runs it against the same ids', async () => {
    await controller.run('delete', ['a', 'b']);
    expect(api.deleteAssets).toHaveBeenCalledWith({
      assetBulkDeleteDto: { ids: ['a', 'b'], force: false, libraryScope: 'personal' },
    });
    // The trashed assets left the page, so the session drops its references to them.
    expect(dispatch).toHaveBeenCalledWith({ type: 'mutated', removedIds: ['a', 'b'] });

    // FL-2126: it says where they went, with Undo beside it
    expect(toastManager.primary).toHaveBeenCalledWith(
      { description: 'frameleaf_bulk_trash_done', button: expect.any(Function) },
      expect.anything(),
    );
    expect(controller.undo?.label).toBe('frameleaf_bulk_restore');
    await controller.undo!.run();
    expect(api.restoreAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a', 'b'] } });
    expect(controller.undo).toBeNull();
  });

  it('takes moved items off the album page, and keeps them there when the move is undone (FL-846)', async () => {
    api.moveAlbumAssets = vi.fn().mockResolvedValue([
      { id: 'a', success: true },
      { id: 'b', success: true },
    ]);
    await controller.run('move-to-album', ['a', 'b'], { albumId: 'from', targetAlbumId: 'to' });
    expect(dispatch).toHaveBeenCalledWith({ type: 'mutated', removedIds: ['a', 'b'] });

    dispatch.mockClear();
    await controller.undo!.run();
    expect(api.moveAlbumAssets).toHaveBeenLastCalledWith({
      id: 'to',
      albumMoveAssetsDto: { targetAlbumId: 'from', assetIds: ['a', 'b'] },
    });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mutated' }));
  });

  it('runs a small selection here, with undo, and never queues a job', async () => {
    const ids = Array.from({ length: DURABLE_BULK_THRESHOLD }, (_, index) => `id-${index}`);
    // Undo reverses only items known to have changed (FL-529).
    const stateById = Object.fromEntries(ids.map((id) => [id, { isFavorite: false }]));
    controller = new BulkController({
      dispatch,
      gateway: api,
      queued,
      tracker,
      archive: archive as never,
      context: () => ({ stateById }),
    });

    await controller.run('favorite', ids);

    expect(api.updateAssets).toHaveBeenCalled();
    expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
    expect(controller.undo).not.toBeNull();
  });

  it('dates a large selection to a decade here, as one Doctor batch with an Undo (FL-936)', async () => {
    const ids = Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`);
    const applyDateFix = vi.fn().mockResolvedValue({ batch: { id: 'batch' }, skipped: [] });
    const undoDateFix = vi.fn().mockResolvedValue({ id: 'batch' });
    Object.assign(api, { applyDateFix, undoDateFix });

    await controller.run('change-date', ids, { dateMode: 'set', dateAccuracy: 'decade', year: 1970 });
    expect(applyDateFix).toHaveBeenCalledWith({
      dateDoctorFixDto: { assetIds: ids, dateAccuracy: 'decade', year: 1970 },
    });
    expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
    expect(controller.undo?.label).toBe('frameleaf_bulk_change_date');

    await controller.undo!.run();
    expect(undoDateFix).toHaveBeenCalledWith({ id: 'batch' });
    expect(controller.undo).toBeNull();
  });

  it('hands a selection above the threshold to the server as a durable job', async () => {
    const ids = Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`);

    const result = await controller.run('favorite', ids);

    expect(result).toBeNull();
    expect(api.updateAssets).not.toHaveBeenCalled();
    expect(api.createBulkMediaOperation).toHaveBeenCalledWith({
      mediaOperationBulkCreateDto: expect.objectContaining({ action: 'favorite', assetIds: ids }),
    });
    expect(controller.undo).toBeNull();
    expect(queued).toHaveBeenCalled();
  });

  it('keeps a large delete on the page with a loader on every tile until the job answers for it', async () => {
    const ids = Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`);

    await controller.run('delete', ids);

    // Nothing leaves the page at submit; the tracker removes items as the job finishes them.
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mutated' }));
    expect(tracker.track).toHaveBeenCalledWith('delete', 'job-1', ids);
  });

  it('follows each part of a set split across several jobs with its own ids', async () => {
    vi.mocked(api.createBulkMediaOperation)
      .mockResolvedValueOnce({ id: 'job-1' } as never)
      .mockResolvedValueOnce({ id: 'job-2' } as never);
    const ids = Array.from({ length: 50_001 }, (_, index) => `id-${index}`);

    await controller.run('favorite', ids);

    expect(tracker.track).toHaveBeenCalledWith('favorite', 'job-1', ids.slice(0, 50_000));
    expect(tracker.track).toHaveBeenCalledWith('favorite', 'job-2', ids.slice(50_000));
  });

  it('keeps a large download in this tab, because only this tab can receive it', async () => {
    const ids = Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`);
    (api as unknown as { downloadArchive: unknown }).downloadArchive = vi.fn().mockResolvedValue(undefined);

    await controller.run('download', ids);

    expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
  });

  it('resolves everything matching once and queues exactly those ids against the frozen scope', async () => {
    const scope = structuredClone(session.state);
    const requestId = '6f1c1b0e-8d7a-4c2e-9b1a-0d3e5f7a9b2c';
    await controller.runMatching('favorite', scope, { submittedTotal: 2, requestId });

    expect(api.createBulkMediaOperation).toHaveBeenCalledWith({
      mediaOperationBulkCreateDto: expect.objectContaining({
        action: 'favorite',
        assetIds: ['a', 'b'],
        submittedTotal: 2,
        truncated: false,
        requestId,
        scope,
      }),
    });
    expect(api.updateAssets).not.toHaveBeenCalled();
    // The server owns the job now; Activity shows it, so the tab's own record is dropped.
    expect(session.operations).toHaveLength(0);
    expect(queued).toHaveBeenCalled();
    expect(tracker.track).toHaveBeenCalledWith('favorite', 'job-1', ['a', 'b']);
  });

  it('reports a refused scope as a failed operation without calling anything', async () => {
    // A shared space with an id resolves to the album condition it is (FL-48 map/space
    // follow-ups, `bulk-operations.spec.ts`); a space scope with none is still refused, the
    // same as an album scope with none.
    await controller.runMatching('archive', {
      ...session.state,
      scope: { kind: 'space' },
    });
    expect(session.operations[0].status).toBe('failed');
    expect(session.operations[0].errorKey).toBe('frameleaf_bulk_reason_scope_unsupported');
    expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
  });

  it('keeps a rejected submit as a failed record that retry runs again under the same key', async () => {
    vi.mocked(api.createBulkMediaOperation).mockRejectedValueOnce(new Error('offline'));

    await controller.runMatching('favorite', session.state, { submittedTotal: 2 });
    expect(session.operations).toHaveLength(1);
    expect(session.operations[0].status).toBe('failed');

    await controller.retry(session.operations[0]);
    expect(api.createBulkMediaOperation).toHaveBeenCalledTimes(2);
    expect(session.operations).toHaveLength(0);
  });

  it('retries a failed hand-off with the payload it was submitted with', async () => {
    vi.mocked(api.createBulkMediaOperation).mockRejectedValueOnce(new Error('offline'));

    await controller.runMatching('add-to-album', session.state, { payload: { albumId: 'album-1' }, submittedTotal: 2 });
    expect(session.operations[0].status).toBe('failed');

    await controller.retry(session.operations[0]);
    expect(api.createBulkMediaOperation).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.createBulkMediaOperation).mock.calls[1][0].mediaOperationBulkCreateDto.payload).toEqual({
      albumId: 'album-1',
    });
    expect(session.operations).toHaveLength(0);
  });

  it('cancels while the matching set is still being found, before anything is queued', async () => {
    let resolveSearch: (value: unknown) => void = () => {};
    vi.mocked(api.searchAssets).mockImplementation(
      (() => new Promise((resolve) => (resolveSearch = resolve))) as never,
    );

    const running = controller.runMatching('archive', session.state, {
      submittedTotal: 2,
      requestId: 'request-1',
    });
    controller.cancel('request-1');
    resolveSearch(page(['a'], '2', 50));
    await running;

    expect(session.operations[0].status).toBe('cancelled');
    expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
    expect(api.updateAssets).not.toHaveBeenCalled();
  });
  describe('a transactional archive (FL-32)', () => {
    it('archives a large selection as one operation, follows its job and keeps an Undo', async () => {
      const ids = Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`);
      archive.createArchiveOperation.mockResolvedValue(operationOf({ count: ids.length, pending: ids.length }));

      await controller.run('archive', ids);

      expect(archive.createArchiveOperation).toHaveBeenCalledWith({
        archiveOperationCreateDto: { requestKey: expect.any(String), assetIds: ids },
      });
      expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
      expect(tracker.track).toHaveBeenCalledWith('archive', 'archive-job', ids);
      expect(queued).toHaveBeenCalled();
      expect(controller.undo?.label).toBe('frameleaf_bulk_archive');

      await controller.undo!.run();

      expect(archive.undoArchiveOperation).toHaveBeenCalledWith({
        id: 'op-1',
        archiveOperationUndoDto: { requestKey: expect.any(String) },
      });
      expect(controller.undo).toBeNull();
    });

    it('archives a resolved matching set as one operation under the hand-off request key', async () => {
      const requestId = '6f1c1b0e-8d7a-4c2e-9b1a-0d3e5f7a9b2c';

      await controller.runMatching('archive', structuredClone(session.state), { submittedTotal: 2, requestId });

      expect(archive.createArchiveOperation).toHaveBeenCalledWith({
        archiveOperationCreateDto: { requestKey: requestId, assetIds: ['a', 'b'] },
      });
      expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
      expect(session.operations).toHaveLength(0);
      expect(tracker.track).toHaveBeenCalledWith('archive', 'archive-job', ['a', 'b']);
    });

    it('prepares the matching set on the server and archives only the confirmed count', async () => {
      const prepared = operationOf({
        scope: ArchiveOperationScope.MatchingOwnedTimeline,
        prepared: true,
        count: 1200,
        archiveJobId: null,
        undoable: false,
      });
      archive.prepareArchiveOperation.mockResolvedValue(prepared);
      archive.confirmArchiveOperation.mockResolvedValue(operationOf({ count: 1200 }));

      expect(await controller.prepareArchive()).toEqual(prepared);
      expect(archive.prepareArchiveOperation).toHaveBeenCalledWith({
        archiveOperationPrepareDto: { requestKey: expect.any(String), scope: 'matching-owned-timeline' },
      });
      expect(archive.confirmArchiveOperation).not.toHaveBeenCalled();

      expect(await controller.confirmArchive(prepared)).toBe(true);
      expect(archive.confirmArchiveOperation).toHaveBeenCalledWith({
        id: prepared.id,
        archiveOperationConfirmDto: { requestKey: prepared.requestKey },
      });
      expect(controller.undo).not.toBeNull();
      // Confirming clears the selection, so the bar and its Undo close: the toast's Undo must stay
      // as long as every other undo toast, not the 3 s default.
      expect(toastManager.primary).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'frameleaf_bulk_queued', button: expect.any(Function) }),
        { timeout: 8000 },
      );
    });

    it('starts nothing when the prepared selection expired before it was confirmed', async () => {
      archive.confirmArchiveOperation.mockRejectedValue(Object.assign(new Error('expired'), { status: 410 }));

      expect(await controller.confirmArchive(operationOf({ prepared: true }))).toBe(false);
      expect(controller.undo).toBeNull();
      expect(queued).not.toHaveBeenCalled();
    });

    it('offers the latest recent archive’s Undo again after a reload, and not an old one', async () => {
      const now = Date.parse('2026-09-23T12:00:00.000Z');
      archive.getArchiveOperations.mockResolvedValue([
        operationOf({ id: 'finished', undoable: false, createdAt: '2026-09-23T11:59:00.000Z' }),
        operationOf({ id: 'recent', createdAt: '2026-09-23T11:50:00.000Z' }),
      ]);

      await controller.restoreArchiveUndo(now);
      await controller.undo!.run();

      expect(archive.undoArchiveOperation).toHaveBeenCalledWith(expect.objectContaining({ id: 'recent' }));

      // shown once as the prototype's toast, with Undo on it, without a selection
      expect(toastManager.primary).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'frameleaf_bulk_archive_undo_available', button: expect.any(Function) }),
        { timeout: 8000 },
      );
      vi.mocked(toastManager.primary).mockClear();
      controller.undo = null;
      await controller.restoreArchiveUndo(now);
      expect(controller.undo).not.toBeNull();
      expect(toastManager.primary).not.toHaveBeenCalled();

      controller.undo = null;
      archive.getArchiveOperations.mockResolvedValue([operationOf({ createdAt: '2026-09-23T10:00:00.000Z' })]);
      await controller.restoreArchiveUndo(now);
      expect(controller.undo).toBeNull();
    });
    it('refuses an archive larger than one operation instead of archiving it short (P2-2)', async () => {
      const ids = Array.from({ length: 50_001 }, (_, index) => `id-${index}`);

      await controller.run('archive', ids);

      expect(archive.createArchiveOperation).not.toHaveBeenCalled();
      expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
      expect(toastManager.warning).toHaveBeenCalledWith('frameleaf_bulk_reason_archive_too_many');
    });

    it('refuses a filtered matching set that was cut short, keeping the truncated notice (P2-2)', async () => {
      const ids = Array.from({ length: 50_001 }, (_, index) => `id-${index}`);
      vi.mocked(api.searchAssets).mockResolvedValue(page(ids, null, 60_000) as never);

      await controller.runMatching('archive', structuredClone(session.state), { submittedTotal: 60_000 });

      expect(archive.createArchiveOperation).not.toHaveBeenCalled();
      expect(api.createBulkMediaOperation).not.toHaveBeenCalled();
      expect(session.operations[0]).toEqual(
        expect.objectContaining({
          status: 'failed',
          errorKey: 'frameleaf_bulk_reason_archive_too_many',
          truncated: true,
        }),
      );
    });

    it('does not follow tiles when the server left some of the selection out', async () => {
      archive.createArchiveOperation.mockResolvedValue(operationOf({ count: 2, pending: 1, skipped: 1 }));

      await controller.run(
        'archive',
        Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`),
      );

      expect(tracker.track).not.toHaveBeenCalled();
    });

    it('says nothing was queued when no job started', async () => {
      archive.createArchiveOperation.mockResolvedValue(
        operationOf({ archiveJobId: null, pending: 0, skipped: 2, undoable: false }),
      );

      await controller.run(
        'archive',
        Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`),
      );

      expect(toastManager.primary).toHaveBeenCalledWith('frameleaf_bulk_archive_nothing_selected');
      expect(queued).not.toHaveBeenCalled();
      expect(controller.undo).toBeNull();
    });

    it('retries a hand-off whose answer was lost with the same selection under the same key', async () => {
      const requestId = '6f1c1b0e-8d7a-4c2e-9b1a-0d3e5f7a9b2c';
      archive.createArchiveOperation.mockRejectedValueOnce(new Error('offline'));
      await controller.runMatching('archive', structuredClone(session.state), { submittedTotal: 2, requestId });
      expect(session.operations[0].status).toBe('failed');

      // the view changed meanwhile; the retry must not resolve it again
      vi.mocked(api.searchAssets).mockResolvedValue(page(['a', 'b', 'c'], null, 3) as never);
      await controller.retry(session.operations[0]);

      expect(archive.createArchiveOperation).toHaveBeenLastCalledWith({
        archiveOperationCreateDto: { requestKey: requestId, assetIds: ['a', 'b'] },
      });
    });

    it('shows the expired notice when the prepared selection is gone (P3)', async () => {
      archive.confirmArchiveOperation.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));

      expect(await controller.confirmArchive(operationOf({ prepared: true }))).toBe(false);
      expect(toastManager.warning).toHaveBeenCalledWith('frameleaf_bulk_archive_expired');
    });

    it('sends one undo per offer, and keeps the offer under the same key when it fails (P2-6)', async () => {
      await controller.run(
        'archive',
        Array.from({ length: DURABLE_BULK_THRESHOLD + 1 }, (_, index) => `id-${index}`),
      );
      const undo = controller.undo!;
      let answer!: () => void;
      archive.undoArchiveOperation.mockReturnValueOnce(
        new Promise((_resolve, reject) => (answer = () => reject(new Error('offline')))),
      );

      const clicks = [undo.run(), undo.run()];
      answer();
      await Promise.all(clicks);

      expect(archive.undoArchiveOperation).toHaveBeenCalledTimes(1);
      expect(controller.undo).toBe(undo);

      await controller.undo!.run();
      const keys = archive.undoArchiveOperation.mock.calls.map(
        ([request]) =>
          (request as { archiveOperationUndoDto: { requestKey: string } }).archiveOperationUndoDto.requestKey,
      );
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
    });

    it('offers a restored Undo only for this session’s own archives (P2-3)', async () => {
      archive.getArchiveOperations.mockResolvedValue([
        operationOf({ id: 'other-device', currentSession: false } as never),
      ]);

      await controller.restoreArchiveUndo();

      expect(controller.undo).toBeNull();
    });
  });
});
