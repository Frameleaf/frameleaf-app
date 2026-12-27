import {
  AssetJobName,
  AssetVisibility,
  BulkIdErrorReason,
  ImageEnrichmentFilter,
  MediaOperationBulkAction,
  MediaOperationItemStatus,
  MediaOperationStatus,
  SharedLinkType,
} from '@frameleaf/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyDiscoveryQuery } from '$lib/components/discovery/query';
import {
  DURABLE_BULK_MAX_ITEMS,
  DURABLE_BULK_THRESHOLD,
  bulkResultSummary,
  countMatching,
  durableBulkAction,
  durableBulkParts,
  durableItemStates,
  removesFromView,
  matchingScope,
  resolveMatchingIds,
  runBulkAction,
  runBulkOperation,
  shouldRunDurably,
  snapshotSearch,
  submitDurableBulk,
  toDurablePayload,
  type BulkGateway,
} from '$lib/frameleaf/bulk-operations';
import { createLibrarySession, type LibraryViewState } from '$lib/frameleaf/library-session';
import { handledLockedKeyError } from '$lib/frameleaf/locked-key-prompt';

vi.mock('$lib/frameleaf/locked-key-prompt', () => ({
  handledLockedKeyError: vi.fn((error: { status?: number }) => error?.status === 423),
}));

const gateway = () =>
  ({
    updateAssets: vi.fn().mockResolvedValue(undefined),
    updateAsset: vi.fn().mockResolvedValue(undefined),
    updateAssetImageEnrichment: vi.fn().mockResolvedValue(undefined),
    lockAssets: vi.fn().mockResolvedValue(undefined),
    unlockAssets: vi.fn().mockResolvedValue(undefined),
    addAssetsToAlbum: vi.fn(),
    removeAssetFromAlbum: vi.fn(),
    moveAlbumAssets: vi.fn(),
    updateAlbumInfo: vi.fn().mockResolvedValue(undefined),
    deleteAssets: vi.fn().mockResolvedValue(undefined),
    restoreAssets: vi.fn().mockResolvedValue(undefined),
    createStack: vi.fn().mockResolvedValue({ id: 'stack-1' }),
    deleteStacks: vi.fn().mockResolvedValue(undefined),
    tagAssets: vi
      .fn()
      .mockImplementation(({ bulkIdsDto }: { bulkIdsDto: { ids: string[] } }) =>
        Promise.resolve(bulkIdsDto.ids.map((id) => ({ id, success: true }))),
      ),
    untagAssets: vi.fn().mockResolvedValue([]),
    upsertTags: vi.fn().mockResolvedValue([]),
    runAssetJobs: vi.fn().mockResolvedValue(undefined),
    relinkLivePhotos: vi.fn().mockResolvedValue({ results: [] }),
    createSharedLink: vi.fn().mockResolvedValue({ id: 'link-1' }),
    removeSharedLinkAssets: vi.fn(),
    searchAssets: vi.fn(),
    searchSmart: vi.fn(),
    searchAssetStatistics: vi.fn().mockResolvedValue({ total: 0 }),
    createBulkMediaOperation: vi.fn().mockImplementation(() => Promise.resolve({ id: 'job' })),
    applyDateFix: vi.fn().mockResolvedValue({ batch: { id: 'batch' }, skipped: [] }),
    undoDateFix: vi.fn().mockResolvedValue({ id: 'batch' }),
    downloadArchive: vi.fn().mockResolvedValue(undefined),
  }) as unknown as BulkGateway;

const viewState = (patch: Partial<LibraryViewState> = {}): LibraryViewState => ({
  ...createLibrarySession().state,
  ...patch,
});

// FL-48: a structured search pages by cursor, so the next page is announced as `nextCursor`
const page = (ids: string[], nextPage: string | null, total = ids.length) => ({
  albums: { items: [], count: 0, total: 0, facets: [], nextPage: null, nextCursor: null },
  assets: { items: ids.map((id) => ({ id })), count: ids.length, total, facets: [], nextPage, nextCursor: nextPage },
});

describe('bulk actions bind to existing endpoints', () => {
  let api: BulkGateway;

  beforeEach(() => {
    api = gateway();
  });

  it('favorites through the bulk update endpoint and offers the reverse as undo', async () => {
    const context = { stateById: { a: { isFavorite: false }, b: { isFavorite: false } } };
    const result = await runBulkAction('favorite', ['a', 'b'], { gateway: api, context });
    expect(api.updateAssets).toHaveBeenCalledWith({ assetBulkUpdateDto: { ids: ['a', 'b'], isFavorite: true } });
    expect(result.succeeded).toEqual(['a', 'b']);
    expect(result.undo).toEqual({ action: 'unfavorite', ids: ['a', 'b'] });
  });

  // FL-529: undo puts back what each item had, never more.
  it('undoes a favorite or archive only on the items it changed', async () => {
    const stateById = {
      a: { isFavorite: true, isArchived: true },
      b: { isFavorite: false, isArchived: false },
    };
    const favorite = await runBulkAction('favorite', ['a', 'b', 'c'], { gateway: api, context: { stateById } });
    expect(favorite.undo).toEqual({ action: 'unfavorite', ids: ['b'] });
    const archive = await runBulkAction('archive', ['a', 'b'], { gateway: api, context: { stateById } });
    expect(archive.undo).toEqual({ action: 'unarchive', ids: ['b'] });
    const unfavorite = await runBulkAction('unfavorite', ['a', 'b'], { gateway: api, context: { stateById } });
    expect(unfavorite.undo).toEqual({ action: 'favorite', ids: ['a'] });
    const unchanged = await runBulkAction('favorite', ['a'], { gateway: api, context: { stateById } });
    expect(unchanged.undo).toBeUndefined();
  });

  // Send a copy runs through the selection bar's share sheet; a bulk run of it is a wiring mistake.
  it('refuses send-copy loudly instead of reporting an empty success', async () => {
    await expect(runBulkAction('send-copy', ['a'], { gateway: api })).rejects.toThrow(/selection bar/);
    expect(api.updateAssets).not.toHaveBeenCalled();
  });

  it('archives with the visibility field, never by moving the asset', async () => {
    await runBulkAction('archive', ['a'], { gateway: api });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['a'], visibility: AssetVisibility.Archive },
    });
  });

  it('marks sensitive as the lock record, never a visibility, album or enrichment change (FL-34)', async () => {
    const result = await runBulkAction('mark-sensitive', ['a', 'b'], { gateway: api });
    expect(api.lockAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a', 'b'] } });
    expect(api.updateAssets).not.toHaveBeenCalled();
    expect(api.addAssetsToAlbum).not.toHaveBeenCalled();
    expect(api.removeAssetFromAlbum).not.toHaveBeenCalled();
    // what was Locked before is not known here, so nothing is offered back
    expect(result.undo).toBeUndefined();
  });

  it('undoes a lock for the items that were not Locked already (FL-2107)', async () => {
    const result = await runBulkAction('mark-sensitive', ['a', 'b'], {
      gateway: api,
      context: { stateById: { a: { isLocked: false }, b: { isLocked: true } } },
    });
    expect(result.undo).toEqual({ action: 'unmark-sensitive', ids: ['a'] });
  });

  it('unmarks sensitive by unlocking, and undoes it by marking again (FL-34)', async () => {
    const result = await runBulkAction('unmark-sensitive', ['a'], { gateway: api });
    expect(api.unlockAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a'] } });
    expect(api.updateAssets).not.toHaveBeenCalled();
    expect(result.undo).toEqual({ action: 'mark-sensitive', ids: ['a'] });
  });

  it('asks for the passphrase once per Unlock run, whatever the prompt does (FL-721)', async () => {
    const refused = Object.assign(new Error('Locked'), {
      status: 423,
      data: { code: 'locked_key_unavailable', mode: 'advanced' },
    });
    vi.mocked(api.unlockAssets).mockRejectedValue(refused);
    vi.mocked(handledLockedKeyError).mockClear();
    const result = await runBulkAction('unmark-sensitive', ['a', 'b', 'c'], { gateway: api });
    // the batch, then each item alone: four refusals, one prompt
    expect(vi.mocked(api.unlockAssets).mock.calls.length).toBeGreaterThan(1);
    expect(handledLockedKeyError).toHaveBeenCalledTimes(1);
    expect(result.failed).toHaveLength(3);
  });

  it('trashes through delete and undoes through restore', async () => {
    const result = await runBulkAction('delete', ['a'], { gateway: api });
    expect(api.deleteAssets).toHaveBeenCalledWith({
      assetBulkDeleteDto: { ids: ['a'], force: false, libraryScope: 'personal' },
    });
    expect(result.undo).toEqual({ action: 'restore', ids: ['a'] });

    const permanent = await runBulkAction('delete-permanently', ['a'], { gateway: api });
    expect(api.deleteAssets).toHaveBeenCalledWith({ assetBulkDeleteDto: { ids: ['a'], force: true } });
    expect(permanent.undo).toBeUndefined();
  });

  it('FL-1986: a trash from Photos reports what stayed in Boards, and its undo shows those in Photos again', async () => {
    vi.mocked(api.deleteAssets).mockResolvedValueOnce({ keptInBoards: ['b'] });
    const result = await runBulkAction('delete', ['a', 'b'], { gateway: api });
    expect(result.keptInBoards).toEqual(['b']);
    expect(result.undo).toEqual({ action: 'restore', ids: ['a', 'b'], payload: { keptInBoards: ['b'] } });

    await runBulkAction('restore', result.undo!.ids, { gateway: api, payload: result.undo!.payload });
    expect(api.updateAssets).toHaveBeenCalledWith({ assetBulkUpdateDto: { ids: ['b'], libraryScope: 'both' } });
    expect(api.restoreAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a'] } });
  });

  it('sets a date or shifts it, using the one bulk update endpoint for both', async () => {
    await runBulkAction('change-date', ['a'], {
      gateway: api,
      payload: { dateMode: 'set', dateTimeOriginal: '2026-09-22T07:14:00', timeZone: 'America/Edmonton' },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['a'], dateTimeOriginal: '2026-09-22T07:14:00', timeZone: 'America/Edmonton' },
    });

    await runBulkAction('change-date', ['a'], { gateway: api, payload: { dateMode: 'shift', minutes: -120 } });
    expect(api.updateAssets).toHaveBeenLastCalledWith({ assetBulkUpdateDto: { ids: ['a'], dateTimeRelative: -120 } });
  });

  it('keeps each item’s own zone: the same wall time at every item’s own offset (FL-32, T-19)', async () => {
    vi.mocked(api.updateAssets).mockClear();
    const result = await runBulkAction('change-date', ['a', 'b', 'c', 'd'], {
      gateway: api,
      payload: {
        dateMode: 'set',
        dateTimeOriginal: '2024-12-11T18:42',
        offsetMinutesById: { a: -480, b: 60, c: -480 },
      },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['a', 'c'], dateTimeOriginal: '2024-12-11T18:42:00-08:00' },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['b'], dateTimeOriginal: '2024-12-11T18:42:00+01:00' },
    });
    expect(api.updateAssets).toHaveBeenCalledTimes(2);
    // An item whose offset is unknown is reported, not guessed.
    expect(result.outcomes.find((outcome) => outcome.id === 'd')?.status).toBe('failed');
  });

  it('keeps an item’s own IANA zone, with that zone’s offset on the new date (FL-32 review N3)', async () => {
    vi.mocked(api.updateAssets).mockClear();
    await runBulkAction('change-date', ['a', 'b'], {
      gateway: api,
      payload: {
        dateMode: 'set',
        dateTimeOriginal: '2026-07-01T12:00',
        // a was taken in winter (-08:00); the new July date is on daylight time.
        offsetMinutesById: { a: -480, b: 60 },
        timeZoneById: { a: 'America/Vancouver' },
      },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['a'], dateTimeOriginal: '2026-07-01T12:00:00-07:00', timeZone: 'America/Vancouver' },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['b'], dateTimeOriginal: '2026-07-01T12:00:00+01:00' },
    });
  });

  it('dates a selection to a decade as one Doctor batch, and its undo puts that batch back (FL-936)', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => `id-${index}`);
    const payload = { dateMode: 'set', dateAccuracy: 'decade', year: 1970 } as const;
    expect(shouldRunDurably('change-date', ids.length, payload)).toBe(false);

    const result = await runBulkAction('change-date', ids, { gateway: api, payload });
    expect(api.applyDateFix).toHaveBeenCalledTimes(1);
    expect(api.applyDateFix).toHaveBeenCalledWith({
      dateDoctorFixDto: { assetIds: ids, dateAccuracy: 'decade', year: 1970 },
    });
    expect(api.updateAssets).not.toHaveBeenCalled();
    expect(result.undo).toEqual({ action: 'change-date', ids, payload: { undoDateFixId: 'batch' } });

    expect(shouldRunDurably('change-date', ids.length, result.undo!.payload)).toBe(false);
    const undone = await runBulkAction('change-date', ids, { gateway: api, payload: result.undo!.payload });
    expect(api.undoDateFix).toHaveBeenCalledWith({ id: 'batch' });
    expect(undone.succeeded).toEqual(ids);
    expect(undone.undo).toBeUndefined();
  });

  it('sends a month or "around" with the Doctor batch (FL-1814)', async () => {
    await runBulkAction('change-date', ['a'], {
      gateway: api,
      payload: { dateMode: 'set', dateAccuracy: 'year', year: 1987, dateDetail: 'month', month: 3 },
    });
    await runBulkAction('change-date', ['a'], {
      gateway: api,
      payload: { dateMode: 'set', dateAccuracy: 'year', year: 1987, dateDetail: 'about' },
    });
    expect(api.applyDateFix).toHaveBeenNthCalledWith(1, {
      dateDoctorFixDto: { assetIds: ['a'], dateAccuracy: 'year', year: 1987, dateDetail: 'month', month: 3 },
    });
    expect(api.applyDateFix).toHaveBeenNthCalledWith(2, {
      dateDoctorFixDto: { assetIds: ['a'], dateAccuracy: 'year', year: 1987, dateDetail: 'about' },
    });
  });

  it('fixes dates as one Date & Time Doctor fix, a zone keeping the clock time, and reports a fix the server refused (FL-943)', async () => {
    await runBulkAction('fix-dates', ['a', 'b'], { gateway: api, payload: { timeZone: 'Europe/Paris' } });
    expect(api.applyDateFix).toHaveBeenCalledWith({
      dateDoctorFixDto: { assetIds: ['a', 'b'], timeZone: 'Europe/Paris', keepWallTime: true },
    });

    const result = await runBulkAction('fix-dates', ['a', 'b'], {
      gateway: api,
      payload: { dateMode: 'shift', minutes: -420 },
    });
    expect(api.applyDateFix).toHaveBeenLastCalledWith({
      dateDoctorFixDto: { assetIds: ['a', 'b'], shiftMinutes: -420 },
    });
    expect(result.succeeded).toEqual(['a', 'b']);

    // a photo the server leaves as it is never shows as fixed
    vi.mocked(api.applyDateFix).mockResolvedValueOnce({ batch: { id: 'batch' }, skipped: ['b'] } as never);
    const partly = await runBulkAction('fix-dates', ['a', 'b'], { gateway: api, payload: { timeZone: 'UTC' } });
    expect(partly.succeeded).toEqual(['a']);
    expect(partly.skipped).toMatchObject([{ id: 'b', reasonKey: 'frameleaf_bulk_reason_date_unchanged' }]);

    // nothing is sent once the run was cancelled
    vi.mocked(api.applyDateFix).mockClear();
    const controller = new AbortController();
    controller.abort();
    const cancelled = await runBulkAction('fix-dates', ['a'], {
      gateway: api,
      payload: { timeZone: 'UTC' },
      signal: controller.signal,
    });
    expect(cancelled.cancelled).toBe(true);
    expect(api.applyDateFix).not.toHaveBeenCalled();

    vi.mocked(api.applyDateFix).mockRejectedValueOnce(new Error('Nothing to fix'));
    const nothing = await runBulkAction('fix-dates', ['a'], { gateway: api, payload: { timeZone: 'UTC' } });
    expect(nothing.failed).toMatchObject([{ id: 'a', message: 'Nothing to fix' }]);
    // one fix is one row in Recent fixes: it never goes to the durable runner in pieces
    expect(shouldRunDurably('fix-dates', DURABLE_BULK_THRESHOLD + 1)).toBe(false);
  });

  it('never hands a keep-each-zone change to the server as a durable job', () => {
    expect(shouldRunDurably('change-date', DURABLE_BULK_THRESHOLD + 1)).toBe(true);
    expect(shouldRunDurably('change-date', DURABLE_BULK_THRESHOLD + 1, { offsetMinutesById: {} })).toBe(false);
  });

  it('creates the tags the user typed before applying them', async () => {
    vi.mocked(api.upsertTags).mockResolvedValue([{ id: 'tag-new', name: 'Hikes' }] as never);
    const result = await runBulkAction('tag', ['a'], {
      gateway: api,
      payload: { tagIds: ['tag-1'], newTagNames: ['Hikes'] },
    });
    expect(api.upsertTags).toHaveBeenCalledWith({ tagUpsertDto: { tags: ['Hikes'] } });
    expect(api.tagAssets).toHaveBeenCalledWith({ id: 'tag-1', bulkIdsDto: { ids: ['a'] } });
    expect(api.tagAssets).toHaveBeenCalledWith({ id: 'tag-new', bulkIdsDto: { ids: ['a'] } });
    expect(result.succeeded).toEqual(['a']);
    expect(result.undo).toEqual({
      action: 'untag',
      ids: ['a'],
      payload: { tagIds: ['tag-1', 'tag-new'], untagIdsByTag: { 'tag-1': ['a'], 'tag-new': ['a'] } },
    });
  });

  // FL-529: an item that already had the tag keeps it on Undo.
  it('undoes a tag only where it was added, and untags only those', async () => {
    vi.mocked(api.tagAssets).mockResolvedValue([
      { id: 'a', success: false, error: 'duplicate' },
      { id: 'b', success: true },
      { id: 'c', success: false, error: 'no_permission' },
    ] as never);
    const result = await runBulkAction('tag', ['a', 'b', 'c'], { gateway: api, payload: { tagIds: ['tag-1'] } });
    expect(result.succeeded).toEqual(['a', 'b']);
    expect(result.failed.map((outcome) => outcome.id)).toEqual(['c']);
    expect(result.undo).toEqual({
      action: 'untag',
      ids: ['b'],
      payload: { tagIds: ['tag-1'], untagIdsByTag: { 'tag-1': ['b'] } },
    });

    await runBulkAction('untag', result.undo!.ids, { gateway: api, payload: result.undo!.payload });
    expect(api.untagAssets).toHaveBeenCalledTimes(1);
    expect(api.untagAssets).toHaveBeenCalledWith({ id: 'tag-1', bulkIdsDto: { ids: ['b'] } });
  });

  it('removes the location with null coordinates and never as a durable job (FL-51)', async () => {
    const api = gateway();
    const result = await runBulkAction('change-location', ['a', 'b'], {
      gateway: api,
      payload: { clearLocation: true },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['a', 'b'], latitude: null, longitude: null },
    });
    expect(result.succeeded).toEqual(['a', 'b']);
    expect(shouldRunDurably('change-location', DURABLE_BULK_THRESHOLD + 1, { clearLocation: true })).toBe(false);
    expect(shouldRunDurably('change-location', DURABLE_BULK_THRESHOLD + 1, { latitude: 1, longitude: 2 })).toBe(true);
  });

  it('stacks with the chosen primary first and undoes by deleting the stack', async () => {
    const result = await runBulkAction('stack', ['a', 'b', 'c'], { gateway: api, payload: { primaryId: 'b' } });
    expect(api.createStack).toHaveBeenCalledWith({ stackCreateDto: { assetIds: ['b', 'a', 'c'] } });
    expect(result.undo).toEqual({ action: 'unstack', ids: ['b', 'a', 'c'], payload: { stackIds: ['stack-1'] } });
  });

  it.each([
    ['edit_family_too_large', 'frameleaf_bulk_reason_stack_too_large'],
    ['edit_evidence_unavailable', 'frameleaf_bulk_reason_stack_changed'],
    ['Not found or no asset.update access', 'frameleaf_bulk_reason_failed'],
  ])('says why a stack was refused: %s', async (message, reasonKey) => {
    vi.mocked(api.createStack).mockRejectedValueOnce(new Error(message));
    const result = await runBulkAction('stack', ['a', 'b'], { gateway: api });
    expect(result.failed).toEqual(['a', 'b'].map((id) => ({ id, status: 'failed', reasonKey, message })));
  });

  it('queues the per-item refresh jobs by name', async () => {
    await runBulkAction('refresh-thumbnails', ['a'], { gateway: api });
    await runBulkAction('refresh-metadata', ['a'], { gateway: api });
    await runBulkAction('refresh-encoded', ['a'], { gateway: api });
    await runBulkAction('refresh-faces', ['a'], { gateway: api });
    expect(vi.mocked(api.runAssetJobs).mock.calls.map(([argument]) => argument.assetJobsDto.name)).toEqual([
      AssetJobName.RegenerateThumbnail,
      AssetJobName.RefreshMetadata,
      AssetJobName.TranscodeVideo,
      AssetJobName.RefreshFaces,
    ]);
  });

  it('shares a link over the individual assets', async () => {
    await runBulkAction('create-shared-link', ['a', 'b'], { gateway: api });
    expect(api.createSharedLink).toHaveBeenCalledWith({
      sharedLinkCreateDto: { type: SharedLinkType.Individual, assetIds: ['a', 'b'] },
    });
  });

  it('downloads through the client archive flow rather than per asset', async () => {
    await runBulkAction('download', ['a', 'b'], { gateway: api, payload: { fileName: 'Frameleaf' } });
    expect(api.downloadArchive).toHaveBeenCalledWith('Frameleaf', { assetIds: ['a', 'b'] });
  });

  it('reports a download as failed when its archive fails, not as a success (FL-45)', async () => {
    vi.mocked(api.downloadArchive).mockRejectedValueOnce(new Error('offline'));
    const result = await runBulkAction('download', ['a', 'b'], { gateway: api });
    expect(result.succeeded).toEqual([]);
    expect(result.failed.map((outcome) => outcome.id)).toEqual(['a', 'b']);
  });

  it('reports a cancelled download as cancelled (FL-45)', async () => {
    vi.mocked(api.downloadArchive).mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
    const result = await runBulkAction('download', ['a', 'b'], { gateway: api });
    expect(result.cancelled).toBe(true);
    expect(result.succeeded).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('refuses to run an action whose payload is missing', async () => {
    await expect(runBulkAction('add-to-album', ['a'], { gateway: api })).rejects.toThrow(/albumId/);
  });

  it('relinks a batch of still + video pairs and reports each pair on its own (FL-70)', async () => {
    vi.mocked(api.relinkLivePhotos).mockResolvedValue({
      results: [
        { photoId: 'photo-a', videoId: 'video-a', success: true },
        { photoId: 'photo-b', videoId: 'video-b', success: false, error: 'Video is already linked to another image' },
      ],
    } as never);

    const result = await runBulkAction('relink-live-photo', ['photo-a', 'photo-b'], {
      gateway: api,
      payload: {
        pairs: [
          { photoId: 'photo-a', videoId: 'video-a' },
          { photoId: 'photo-b', videoId: 'video-b' },
        ],
      },
    });

    expect(api.relinkLivePhotos).toHaveBeenCalledWith({
      livePhotoRelinkDto: {
        pairs: [
          { photoId: 'photo-a', videoId: 'video-a' },
          { photoId: 'photo-b', videoId: 'video-b' },
        ],
      },
    });
    expect(result.succeeded).toEqual(['photo-a']);
    expect(result.failed).toEqual([
      expect.objectContaining({
        id: 'photo-b',
        status: 'failed',
        message: 'Video is already linked to another image',
      }),
    ]);
  });

  it('drops a pair whose photo is not part of this selection before asking the server', async () => {
    await runBulkAction('relink-live-photo', ['photo-a'], {
      gateway: api,
      payload: {
        pairs: [
          { photoId: 'photo-a', videoId: 'video-a' },
          { photoId: 'photo-b', videoId: 'video-b' },
        ],
      },
    });

    expect(api.relinkLivePhotos).toHaveBeenCalledWith({
      livePhotoRelinkDto: { pairs: [{ photoId: 'photo-a', videoId: 'video-a' }] },
    });
  });
});

describe('partial failures are reported per item', () => {
  let api: BulkGateway;

  beforeEach(() => {
    api = gateway();
  });

  it('maps an endpoint that answers per id straight through', async () => {
    vi.mocked(api.addAssetsToAlbum).mockResolvedValue([
      { id: 'a', success: true },
      { id: 'b', success: false, error: 'duplicate' },
      { id: 'c', success: false, error: 'no_permission', errorMessage: 'Not yours' },
    ] as never);

    const result = await runBulkAction('add-to-album', ['a', 'b', 'c'], {
      gateway: api,
      payload: { albumId: 'album-1' },
    });
    // An item already in the album is where it was asked to be, so it is not a failure.
    expect(result.succeeded).toEqual(['a', 'b']);
    expect(result.failed.map((outcome) => outcome.reasonKey)).toEqual(['frameleaf_bulk_reason_no_permission']);
    // Undo takes out only what this run put in.
    expect(result.undo).toEqual({ action: 'remove-from-album', ids: ['a'], payload: { albumId: 'album-1' } });
  });

  it('removes from an album per item, reports the ones it could not, and never touches originals (FL-53)', async () => {
    vi.mocked(api.removeAssetFromAlbum).mockResolvedValue([
      { id: 'a', success: true },
      { id: 'b', success: false, error: 'not_found' },
      { id: 'c', success: false, error: 'no_permission' },
    ] as never);

    const result = await runBulkAction('remove-from-album', ['a', 'b', 'c'], {
      gateway: api,
      payload: { albumId: 'album-1' },
    });

    expect(result.succeeded).toEqual(['a']);
    expect(result.failed.map(({ id, reasonKey }) => [id, reasonKey])).toEqual([
      ['b', 'frameleaf_bulk_reason_not_found'],
      ['c', 'frameleaf_bulk_reason_no_permission'],
    ]);
    // Membership only: the items stay in the library.
    expect(api.deleteAssets).not.toHaveBeenCalled();
    expect(result.undo).toEqual({ action: 'add-to-album', ids: ['a'], payload: { albumId: 'album-1' } });
    expect(bulkResultSummary(result).key).toBe('frameleaf_bulk_summary_partial');
  });

  it('moves to another album in one call per batch, and its undo moves them back (FL-846)', async () => {
    vi.mocked(api.moveAlbumAssets).mockResolvedValue([
      { id: 'a', success: true },
      // Already in the target: it only left the source.
      { id: 'b', success: true, error: 'duplicate' },
      { id: 'c', success: false, error: 'no_permission' },
    ] as never);

    const result = await runBulkAction('move-to-album', ['a', 'b', 'c'], {
      gateway: api,
      payload: { albumId: 'from', targetAlbumId: 'to' },
    });

    expect(api.moveAlbumAssets).toHaveBeenCalledWith({
      id: 'from',
      albumMoveAssetsDto: { targetAlbumId: 'to', assetIds: ['a', 'b', 'c'] },
    });
    expect(result.succeeded).toEqual(['a', 'b']);
    expect(result.failed.map(({ id }) => id)).toEqual(['c']);
    // Membership only: nothing is trashed or removed.
    expect(api.deleteAssets).not.toHaveBeenCalled();
    expect(api.removeAssetFromAlbum).not.toHaveBeenCalled();
    expect(result.undo).toEqual({
      action: 'move-to-album',
      ids: ['a', 'b'],
      payload: { albumId: 'to', targetAlbumId: 'from', alreadyInSource: ['b'] },
    });
    expect(removesFromView('move-to-album')).toBe(true);

    // The undo: 'a' moves back; 'b' was in both albums, so it only goes back into the one it left.
    vi.mocked(api.moveAlbumAssets)
      .mockReset()
      .mockResolvedValue([{ id: 'a', success: true }] as never);
    vi.mocked(api.addAssetsToAlbum).mockResolvedValue([{ id: 'b', success: true }] as never);
    const undone = await runBulkAction(result.undo!.action, result.undo!.ids, {
      gateway: api,
      payload: result.undo!.payload,
    });
    expect(api.moveAlbumAssets).toHaveBeenCalledWith({
      id: 'to',
      albumMoveAssetsDto: { targetAlbumId: 'from', assetIds: ['a'] },
    });
    expect(api.addAssetsToAlbum).toHaveBeenCalledWith({ id: 'from', bulkIdsDto: { ids: ['b'] } });
    expect(undone.succeeded).toEqual(['b', 'a']);
    expect(undone.undo).toBeUndefined();
  });

  it('keeps what was added when a later batch of an album add fails outright (FL-53)', async () => {
    vi.mocked(api.addAssetsToAlbum).mockImplementation((({ bulkIdsDto }: { bulkIdsDto: { ids: string[] } }) =>
      bulkIdsDto.ids.includes('b')
        ? Promise.reject(new Error('album went away'))
        : Promise.resolve(bulkIdsDto.ids.map((id) => ({ id, success: true })))) as never);

    const result = await runBulkAction('add-to-album', ['a', 'b', 'c'], {
      gateway: api,
      payload: { albumId: 'album-1' },
    });

    expect(result.succeeded).toEqual(['a', 'c']);
    expect(result.failed.map(({ id }) => id)).toEqual(['b']);
    expect(result.undo).toEqual({ action: 'remove-from-album', ids: ['a', 'c'], payload: { albumId: 'album-1' } });
  });

  it('isolates the failing item when a batch endpoint rejects the whole batch', async () => {
    type UpdateArgument = { assetBulkUpdateDto: { ids: string[] } };
    vi.mocked(api.updateAssets).mockImplementation((({ assetBulkUpdateDto }: UpdateArgument) =>
      assetBulkUpdateDto.ids.includes('b')
        ? Promise.reject(new Error('asset b is offline'))
        : Promise.resolve(undefined)) as never);

    const result = await runBulkAction('favorite', ['a', 'b', 'c'], { gateway: api });
    expect(result.succeeded).toEqual(['a', 'c']);
    expect(result.failed).toEqual([
      { id: 'b', status: 'failed', reasonKey: 'frameleaf_bulk_reason_failed', message: 'asset b is offline' },
    ]);
    // One batch, then one request per item to find out which of them failed.
    expect(api.updateAssets).toHaveBeenCalledTimes(4);
  });

  it('skips assets owned by someone else without attempting them', async () => {
    const result = await runBulkAction('archive', ['mine', 'theirs'], {
      gateway: api,
      context: { currentUserId: 'user-1', ownerById: { mine: 'user-1', theirs: 'user-2' } },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['mine'], visibility: AssetVisibility.Archive },
    });
    expect(result.skipped).toEqual([{ id: 'theirs', status: 'skipped', reasonKey: 'frameleaf_bulk_reason_not_owner' }]);
    expect(result.requested).toBe(2);
  });

  it('summarizes a partial run as partial, not as success', () => {
    expect(
      bulkResultSummary({
        action: 'favorite',
        requested: 3,
        outcomes: [],
        succeeded: ['a'],
        failed: [{ id: 'b', status: 'failed' }],
        skipped: [{ id: 'c', status: 'skipped' }],
        cancelled: false,
      }).key,
    ).toBe('frameleaf_bulk_summary_partial');
  });

  it('stops between batches when cancelled and reports what was done', async () => {
    const controller = new AbortController();
    vi.mocked(api.updateAssets).mockImplementation((() => {
      controller.abort();
      return Promise.resolve(undefined);
    }) as never);

    const ids = Array.from({ length: 1200 }, (_, index) => `asset-${index}`);
    const result = await runBulkAction('favorite', ids, { gateway: api, signal: controller.signal });
    expect(api.updateAssets).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toBe(true);
    expect(result.succeeded).toHaveLength(500);
    expect(bulkResultSummary(result).key).toBe('frameleaf_bulk_summary_cancelled');
  });
});

describe('a matching set is bound to the scope it was taken from', () => {
  let api: BulkGateway;

  beforeEach(() => {
    api = gateway();
  });

  it('applies an album scope on top of the query filter', () => {
    const search = snapshotSearch(
      viewState({
        scope: { kind: 'album', id: 'album-1' },
        query: { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } },
      }),
    );
    expect(search).toEqual({
      kind: 'metadata',
      dto: {
        filter: {
          isFavorite: { eq: true },
          albumIds: { any: ['album-1'] },
          // FL-1804: an album page shows its archived members too, so the matching set has them;
          // nothing from the trash, which a structured search would otherwise include (FL-48).
          visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
          trashedAt: { eq: null },
        },
        size: 250,
      },
    });
  });

  it('keeps the query album condition and requires the scope on top of it (FL-48)', () => {
    const search = snapshotSearch(
      viewState({
        scope: { kind: 'album', id: 'album-1' },
        query: { ...emptyDiscoveryQuery(), filter: { albumIds: { none: ['album-2'] } } },
      }),
    );
    expect(search.kind === 'metadata' && search.dto.filter?.albumIds).toEqual({ none: ['album-2'], all: ['album-1'] });
  });

  /**
   * FL-48 map/space follow-ups: a shared space is an album of kind `space`
   * (`withSpaceScope`/`space-photos.svelte.ts`), so "select all matching" resolves it exactly as it
   * resolves an album scope, instead of refusing it. `resolveMatchingIds`/`countMatching` call the
   * authenticated search endpoints, so the matching set is never wider than what a member already
   * sees in the space; `bulk-actions.spec.ts` covers the viewer-role restriction on top of it.
   */
  it('applies a shared-space scope as the album condition it is', () => {
    const search = snapshotSearch(
      viewState({
        scope: { kind: 'space', id: 'space-1' },
        query: { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } },
      }),
    );
    expect(search).toEqual({
      kind: 'metadata',
      dto: {
        filter: {
          isFavorite: { eq: true },
          albumIds: { any: ['space-1'] },
          visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
          trashedAt: { eq: null },
        },
        size: 250,
      },
    });
  });

  it('keeps a query with its own spaceId as the album condition, independent of the page scope', () => {
    const search = snapshotSearch(viewState({ query: { ...emptyDiscoveryQuery(), spaceId: 'space-2' } }));
    expect(search.kind === 'metadata' && search.dto.filter?.albumIds).toEqual({ any: ['space-2'] });
  });

  it('refuses a space scope with no id, the same as an album scope with no id', () => {
    expect(snapshotSearch(viewState({ scope: { kind: 'space' } }))).toEqual({
      kind: 'unsupported',
      reasonKey: 'frameleaf_bulk_reason_scope_unsupported',
    });
  });

  describe('the scope of a page of its own (FL-1804)', () => {
    const timeline = AssetVisibility.Timeline;

    it('recognises only the page requests the search can answer exactly', () => {
      expect(matchingScope({ albumId: 'album-1', order: 'asc' })).toEqual({ kind: 'album', id: 'album-1' });
      expect(matchingScope({ visibility: timeline, tagId: 'tag-1' })).toEqual({ kind: 'tag', id: 'tag-1' });
      expect(matchingScope({ visibility: timeline, petId: 'pet-1' })).toEqual({ kind: 'pet', id: 'pet-1' });
      expect(matchingScope({ visibility: AssetVisibility.Archive })).toEqual({ kind: 'archive' });
      // an option left undefined is not an option
      expect(matchingScope({ visibility: timeline, tagId: 'tag-1', withChildTags: undefined })).toEqual({
        kind: 'tag',
        id: 'tag-1',
      });
    });

    it('refuses a request it would have to approximate', () => {
      for (const options of [
        undefined,
        {},
        // one item per stack on the page, every member from the search
        { isFavorite: true, withStacked: true },
        { visibility: timeline, withStacked: true, dateType: 'added' },
        { visibility: timeline, withStacked: true, bestPhotos: true },
        // "this tag only" has no filter
        { visibility: timeline, tagId: 'tag-1', withChildTags: false },
        // a person page also shows other people's photos from shared albums
        { visibility: timeline, personId: 'person-1' },
        { personId: 'person-1' },
        // the view menu changed what the page asks for
        { tagId: 'tag-1' },
        { visibility: timeline, petId: 'pet-1', withPartners: false },
        { albumId: 'album-1', visibility: timeline },
        { visibility: AssetVisibility.Locked },
        { visibility: timeline },
      ]) {
        expect(matchingScope(options), JSON.stringify(options)).toBeNull();
      }
    });

    it('requires a tag or a pet on top of what the query says about the same field', () => {
      const tag = snapshotSearch(viewState({ scope: { kind: 'tag', id: 'tag-1' } }));
      expect(tag).toEqual({
        kind: 'metadata',
        dto: {
          filter: { tagIds: { any: ['tag-1'] }, visibility: { eq: timeline }, trashedAt: { eq: null } },
          size: 250,
        },
      });
      const narrowed = snapshotSearch(
        viewState({
          scope: { kind: 'pet', id: 'pet-1' },
          query: { ...emptyDiscoveryQuery(), filter: { petIds: { any: ['pet-2', 'pet-3'] } } },
        }),
      );
      expect(narrowed.kind === 'metadata' && narrowed.dto.filter?.petIds).toEqual({
        any: ['pet-2', 'pet-3'],
        all: ['pet-1'],
      });
    });

    it('resolves the archive as archived items only, and refuses a query that names another visibility', () => {
      const archive = snapshotSearch(viewState({ scope: { kind: 'archive' } }));
      expect(archive.kind === 'metadata' && archive.dto.filter).toEqual({
        visibility: { eq: AssetVisibility.Archive },
        trashedAt: { eq: null },
      });
      expect(
        snapshotSearch(
          viewState({
            scope: { kind: 'archive' },
            query: { ...emptyDiscoveryQuery(), filter: { visibility: { eq: timeline } } },
          }),
        ).kind,
      ).toBe('unsupported');
    });

    it('refuses a tag or pet scope with no id', () => {
      expect(snapshotSearch(viewState({ scope: { kind: 'tag' } })).kind).toBe('unsupported');
      expect(snapshotSearch(viewState({ scope: { kind: 'pet' } })).kind).toBe('unsupported');
    });

    it('acts on every item of a 100,000 item album: no cut at the client bound, and no bucket request', async () => {
      const ids = Array.from({ length: 100_000 }, (_, index) => `asset-${index}`);
      vi.mocked(api.searchAssets).mockImplementation(({ metadataSearchDto }) => {
        const from = Number(metadataSearchDto.cursor ?? 0);
        const to = from + 1000;
        return Promise.resolve(page(ids.slice(from, to), to < ids.length ? String(to) : null)) as never;
      });
      const frozen = viewState({ scope: { kind: 'album', id: 'album-1' } });
      const snapshot = await resolveMatchingIds(frozen, { gateway: api });
      expect(snapshot.truncated).toBe(false);
      expect(snapshot.ids).toHaveLength(100_000);
      expect(api.searchAssets).toHaveBeenCalledTimes(100);

      const outcome = await runBulkOperation(
        { requestId: 'request-album', action: 'favorite', scope: frozen, submittedTotal: 100_000 },
        { gateway: api, context: {} },
      );
      expect(outcome.truncated).toBe(false);
      expect(outcome.succeeded).toHaveLength(100_000);
    });

    it('still cuts the whole library short at the client bound', async () => {
      vi.mocked(api.searchAssets).mockResolvedValue(page(['a', 'b', 'c'], '2') as never);
      const snapshot = await resolveMatchingIds(viewState(), { gateway: api, limit: 2 });
      expect(snapshot.truncated).toBe(true);
    });
  });

  it('includes trashed assets when the view filters on the trash date', () => {
    const search = snapshotSearch(
      viewState({ query: { ...emptyDiscoveryQuery(), filter: { trashedAt: { gte: '2026-01-01' } } } }),
    );
    // FL-48: the trash condition itself includes the trash; the deprecated `withDeleted` the server
    // refuses beside a filter is not sent, and the calendar day goes out as the datetime it means.
    expect(search).toEqual({
      kind: 'metadata',
      dto: {
        filter: { trashedAt: { gte: '2026-01-01T00:00:00.000Z' }, visibility: { eq: AssetVisibility.Timeline } },
        size: 250,
      },
    });
  });

  it('carries the enrichment facet and the similar-photo reference instead of widening the set (FL-48)', () => {
    const enriched = snapshotSearch(
      viewState({ query: { ...emptyDiscoveryQuery(), imageEnrichment: ImageEnrichmentFilter.NsfwReview } }),
    );
    expect(enriched).toMatchObject({ kind: 'metadata', dto: { imageEnrichment: ImageEnrichmentFilter.NsfwReview } });

    const similar = snapshotSearch(viewState({ query: { ...emptyDiscoveryQuery(), queryAssetId: 'asset-1' } }));
    expect(similar).toMatchObject({ kind: 'smart', dto: { queryAssetId: 'asset-1' } });
  });

  it('refuses a locked view, whose visibility depends on an elevated session', () => {
    expect(
      snapshotSearch(
        viewState({
          query: { ...emptyDiscoveryQuery(), filter: { visibility: { eq: AssetVisibility.Locked } } },
        }),
      ),
    ).toEqual({ kind: 'unsupported', reasonKey: 'frameleaf_bulk_reason_scope_unsupported' });
  });

  it('keeps a visibility the view already states', () => {
    const search = snapshotSearch(
      viewState({ query: { ...emptyDiscoveryQuery(), filter: { visibility: { eq: AssetVisibility.Archive } } } }),
    );
    expect(search).toEqual({
      kind: 'metadata',
      dto: { filter: { visibility: { eq: AssetVisibility.Archive }, trashedAt: { eq: null } }, size: 250 },
    });
  });

  it('refuses a query the search API cannot express rather than widening it', () => {
    // A shared-space scope no longer belongs here: FL-48 map/space follow-ups lift that refusal
    // (`applies a shared-space scope as the album condition it is`, above).
    // FL-48: a text search names its field, so it becomes that field's condition...
    expect(
      snapshotSearch(viewState({ query: { ...emptyDiscoveryQuery(), text: 'lake', mode: 'text', textField: 'ocr' } })),
    ).toMatchObject({ kind: 'metadata', dto: { filter: { ocr: { matches: 'lake' } } } });
    // ...unless the filter already constrains that field, where a second condition would change the set.
    const constrained = {
      ...emptyDiscoveryQuery(),
      text: 'lake',
      filter: { originalFileName: { like: 'IMG' } },
    };
    expect(snapshotSearch(viewState({ query: constrained }))).toEqual({
      kind: 'unsupported',
      reasonKey: 'frameleaf_bulk_reason_text_query_unsupported',
    });
    expect(snapshotSearch(viewState({ query: { ...emptyDiscoveryQuery(), text: 'lake', mode: 'smart' } })).kind).toBe(
      'smart',
    );
  });

  it('pages the frozen scope and never copies the live session state', async () => {
    vi.mocked(api.searchAssets)
      .mockResolvedValueOnce(page(['a', 'b'], '2', 3) as never)
      .mockResolvedValueOnce(page(['c'], null, 3) as never);

    const frozen = viewState({ query: { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } } });
    const snapshot = await resolveMatchingIds(frozen, { gateway: api });
    expect(snapshot).toEqual({ ids: ['a', 'b', 'c'], total: 3, truncated: false, cancelled: false });
    // FL-48: a structured search pages by cursor; the deprecated `page` is refused beside a filter.
    expect(vi.mocked(api.searchAssets).mock.calls.map(([argument]) => argument.metadataSearchDto.cursor)).toEqual([
      undefined,
      '2',
    ]);
    expect(vi.mocked(api.searchAssets).mock.calls.some(([argument]) => 'page' in argument.metadataSearchDto)).toBe(
      false,
    );
  });

  it('stops collecting at the client bound and says so', async () => {
    vi.mocked(api.searchAssets).mockResolvedValue(page(['a', 'b', 'c'], '2', 9000) as never);
    const snapshot = await resolveMatchingIds(viewState(), { gateway: api, limit: 2 });
    expect(snapshot.ids).toEqual(['a', 'b']);
    expect(snapshot.truncated).toBe(true);
  });

  it('counts the matching set from the same frozen state', async () => {
    vi.mocked(api.searchAssetStatistics).mockResolvedValue({ total: 4200 } as never);
    const state = viewState({ query: { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } } });
    await expect(countMatching(state, api)).resolves.toBe(4200);
    expect(api.searchAssetStatistics).toHaveBeenCalledWith({
      statisticsSearchDto: {
        filter: { isFavorite: { eq: true }, visibility: { eq: AssetVisibility.Timeline }, trashedAt: { eq: null } },
      },
    });
  });

  it('runs an operation against the frozen scope even after the live query moves on', async () => {
    vi.mocked(api.searchAssets).mockResolvedValue(page(['a', 'b'], null, 2) as never);
    const frozen = viewState({ query: { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } } });
    const progress: string[] = [];

    const outcome = await runBulkOperation(
      { requestId: 'request-1', action: 'archive', scope: frozen, submittedTotal: 2 },
      { gateway: api, onProgress: (value) => void progress.push(`${value.phase}:${value.processed}`) },
    );

    // The filter the request carried is the one the search used.
    expect(vi.mocked(api.searchAssets).mock.calls[0][0].metadataSearchDto.filter).toEqual({
      isFavorite: { eq: true },
      visibility: { eq: AssetVisibility.Timeline },
      trashedAt: { eq: null },
    });
    expect(api.updateAssets).toHaveBeenCalledWith({
      assetBulkUpdateDto: { ids: ['a', 'b'], visibility: AssetVisibility.Archive },
    });
    expect(outcome.requestId).toBe('request-1');
    expect(outcome.succeeded).toEqual(['a', 'b']);
    expect(progress[0]).toBe('resolving:0');
    expect(progress.at(-1)).toBe('running:2');
  });

  it('does not touch anything when the operation is cancelled while resolving', async () => {
    const controller = new AbortController();
    vi.mocked(api.searchAssets).mockImplementation((() => {
      controller.abort();
      return Promise.resolve(page(['a'], '2', 50));
    }) as never);

    const outcome = await runBulkOperation(
      { requestId: 'request-2', action: 'delete', scope: viewState(), submittedTotal: 50 },
      { gateway: api, signal: controller.signal },
    );
    expect(outcome.cancelled).toBe(true);
    expect(api.deleteAssets).not.toHaveBeenCalled();
  });
});

describe('durable bulk operations', () => {
  let api: BulkGateway;

  beforeEach(() => {
    api = gateway();
  });

  it('keeps small selections, downloads, shared links and Locked moves in this tab', () => {
    expect(shouldRunDurably('favorite', DURABLE_BULK_THRESHOLD)).toBe(false);
    expect(shouldRunDurably('favorite', DURABLE_BULK_THRESHOLD + 1)).toBe(true);
    expect(durableBulkAction('download')).toBeNull();
    expect(durableBulkAction('create-shared-link')).toBeNull();
    expect(durableBulkAction('mark-sensitive')).toBe(MediaOperationBulkAction.MarkSensitive);
  });

  it('sends only the payload fields the server knows, and keeps an empty description', () => {
    expect(toDurablePayload({ description: '', fileName: 'x', force: true })).toEqual({ description: '' });
    expect(toDurablePayload({ dateMode: 'shift', minutes: -30 })).toEqual({ dateMode: 'shift', minutes: -30 });
  });

  it('carries still + video pairs through to the durable payload (FL-70)', () => {
    expect(durableBulkAction('relink-live-photo')).toBe(MediaOperationBulkAction.RelinkLivePhoto);
    const pairs = [{ photoId: 'a', videoId: 'x' }];
    expect(toDurablePayload({ pairs })).toEqual({ pairs });
    expect(toDurablePayload({})).toEqual({});
  });

  it('creates typed tags first and sends their ids', async () => {
    vi.mocked(api.upsertTags).mockResolvedValue([{ id: 'tag-new' }] as never);

    await submitDurableBulk('tag', ['a'], { payload: { tagIds: ['tag-1'], newTagNames: ['Summer'] } }, api);

    expect(api.upsertTags).toHaveBeenCalledWith({ tagUpsertDto: { tags: ['Summer'] } });
    expect(api.createBulkMediaOperation).toHaveBeenCalledWith({
      mediaOperationBulkCreateDto: expect.objectContaining({
        action: MediaOperationBulkAction.Tag,
        payload: { tagIds: ['tag-1', 'tag-new'] },
      }),
    });
  });

  it('splits a set larger than one job accepts, keeping the idempotency key on the first part only', async () => {
    const ids = Array.from({ length: DURABLE_BULK_MAX_ITEMS + 2 }, (_, index) => `id-${index}`);
    const requestId = '6f1c1b0e-8d7a-4c2e-9b1a-0d3e5f7a9b2c';

    const created = await submitDurableBulk('archive', ids, { requestId }, api);

    expect(created).toHaveLength(2);
    const calls = vi.mocked(api.createBulkMediaOperation).mock.calls.map(([args]) => args.mediaOperationBulkCreateDto);
    expect(calls[0].assetIds).toHaveLength(DURABLE_BULK_MAX_ITEMS);
    expect(calls[0].requestId).toBe(requestId);
    expect(calls[1].assetIds).toEqual(ids.slice(DURABLE_BULK_MAX_ITEMS));
    expect(calls[1].requestId).toBeUndefined();
  });

  it('does not send a request key the server would reject', async () => {
    await submitDurableBulk('archive', ['a'], { requestId: 'fl-legacy-key' }, api);

    const [[{ mediaOperationBulkCreateDto }]] = vi.mocked(api.createBulkMediaOperation).mock.calls;
    expect(mediaOperationBulkCreateDto.requestId).toBeUndefined();
  });

  it('refuses an action the server does not run', async () => {
    await expect(submitDurableBulk('download', ['a'], {}, api)).rejects.toThrow('frameleaf_bulk_reason_not_durable');
  });
});

describe('durable jobs on the page', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const detail = (overrides: Record<string, unknown> = {}) =>
    ({
      status: MediaOperationStatus.Rendering,
      processedUnits: '0',
      bulkItems: [],
      bulkRetryPending: [],
      bulk: { retried: 0, itemsTruncated: false },
      ...overrides,
    }) as never;

  it('splits and de-duplicates the frozen set exactly as the server will hold it', () => {
    expect(durableBulkParts(['a', 'b', 'a', 'c'])).toEqual([['a', 'b', 'c']]);
    const many = Array.from({ length: DURABLE_BULK_MAX_ITEMS + 1 }, (_, index) => `id-${index}`);
    expect(durableBulkParts(many).map((part) => part.length)).toEqual([DURABLE_BULK_MAX_ITEMS, 1]);
  });

  it('knows which actions take a finished item out of the view', () => {
    expect(removesFromView('delete')).toBe(true);
    expect(removesFromView('delete-permanently')).toBe(true);
    expect(removesFromView('restore')).toBe(true);
    expect(removesFromView('remove-from-album')).toBe(true);
    expect(removesFromView('remove-from-shared-link')).toBe(true);
    expect(removesFromView('favorite')).toBe(false);
  });

  it('removes a marked or unmarked item only from a view it no longer belongs to (FL-34)', () => {
    const timeline = { isLocked: false, revealsLocks: false };
    const revealing = { isLocked: false, revealsLocks: true };
    const locked = { isLocked: true, revealsLocks: false };

    expect(removesFromView('mark-sensitive', timeline)).toBe(true);
    expect(removesFromView('mark-sensitive', revealing)).toBe(false);
    expect(removesFromView('mark-sensitive', locked)).toBe(false);
    expect(removesFromView('unmark-sensitive', timeline)).toBe(false);
    expect(removesFromView('unmark-sensitive', revealing)).toBe(false);
    expect(removesFromView('unmark-sensitive', locked)).toBe(true);
  });

  it('takes an archived item out of a Timeline view and an unarchived one out of Archive (T-17)', () => {
    const timeline = { isLocked: false, revealsLocks: false, visibility: AssetVisibility.Timeline };
    const archive = { isLocked: false, revealsLocks: false, visibility: AssetVisibility.Archive };
    const album = { isLocked: false, revealsLocks: false };

    expect(removesFromView('archive', timeline)).toBe(true);
    expect(removesFromView('archive', archive)).toBe(false);
    expect(removesFromView('archive', album)).toBe(false);
    expect(removesFromView('unarchive', archive)).toBe(true);
    expect(removesFromView('unarchive', timeline)).toBe(false);
    expect(removesFromView('unarchive', album)).toBe(false);
  });

  it('reads answered items as done and the rest as pending while the job runs', () => {
    const states = durableItemStates(ids, detail({ processedUnits: '2' }));

    expect(states.get('a')).toEqual({ state: 'done' });
    expect(states.get('b')).toEqual({ state: 'done' });
    expect(states.get('c')).toEqual({ state: 'pending' });
    expect(states.get('d')).toEqual({ state: 'pending' });
  });

  it('keeps a failure pending until it has had its automatic retry', () => {
    const refusal = { id: 'b', status: MediaOperationItemStatus.Failed, reasonKey: 'frameleaf_bulk_reason_failed' };
    const before = detail({ processedUnits: '4', bulkItems: [refusal] });
    const after = detail({
      status: MediaOperationStatus.Completed,
      processedUnits: '4',
      bulkItems: [refusal],
      bulk: { retried: 1 },
    });

    expect(durableItemStates(ids, before).get('b')).toEqual({ state: 'pending' });
    expect(durableItemStates(ids, after).get('b')).toEqual({
      state: 'failed',
      reasonKey: 'frameleaf_bulk_reason_failed',
    });
  });

  it('shows a refusal at once, and treats "already there" as nothing to show', () => {
    const states = durableItemStates(
      ids,
      detail({
        processedUnits: '4',
        bulkItems: [
          { id: 'a', status: MediaOperationItemStatus.Skipped, reasonKey: 'frameleaf_bulk_reason_no_permission' },
          { id: 'b', status: MediaOperationItemStatus.Skipped, reasonKey: 'frameleaf_bulk_reason_duplicate' },
        ],
      }),
    );

    expect(states.get('a')).toEqual({ state: 'failed', reasonKey: 'frameleaf_bulk_reason_no_permission' });
    expect(states.get('b')).toEqual({ state: 'unchanged' });
  });

  it('keeps items waiting for their retry pending wherever the cursor is', () => {
    const states = durableItemStates(
      ids,
      detail({
        status: MediaOperationStatus.Queued,
        processedUnits: '4',
        bulkRetryPending: ['c'],
        bulk: { retried: 1 },
      }),
    );

    expect(states.get('c')).toEqual({ state: 'pending' });
    expect(states.get('d')).toEqual({ state: 'done' });
  });

  it('leaves unreached items as they were after a cancel, and failed after a failed job', () => {
    const cancelled = detail({ status: MediaOperationStatus.Cancelled, processedUnits: '1' });
    const failed = detail({ status: MediaOperationStatus.Failed, processedUnits: '1' });

    expect(durableItemStates(ids, cancelled).get('d')).toEqual({ state: 'unchanged' });
    expect(durableItemStates(ids, failed).get('d')).toEqual({
      state: 'failed',
      reasonKey: 'frameleaf_bulk_reason_failed',
    });
  });

  it('never calls an item done on a guess when the refusal list was cut short', () => {
    const truncated = detail({
      status: MediaOperationStatus.Completed,
      processedUnits: '4',
      bulk: { retried: 0, itemsTruncated: true },
    });

    const states = [...durableItemStates(ids, truncated).values()].map((state) => state.state);
    expect(states).toEqual(ids.map(() => 'unchanged'));
  });
});

describe('adding to several albums', () => {
  it('counts an item added to any album, and undo removes only what each album newly received', async () => {
    const api = gateway();
    vi.mocked(api.addAssetsToAlbum).mockImplementation(({ id, bulkIdsDto }) =>
      Promise.resolve(
        bulkIdsDto.ids.map((assetId) =>
          (id === 'one') === (assetId === 'a')
            ? { id: assetId, success: false, error: BulkIdErrorReason.Duplicate }
            : { id: assetId, success: true },
        ),
      ),
    );
    vi.mocked(api.removeAssetFromAlbum).mockImplementation(({ bulkIdsDto }) =>
      Promise.resolve(bulkIdsDto.ids.map((id) => ({ id, success: true }))),
    );

    const result = await runBulkAction('add-to-album', ['a', 'b'], {
      gateway: api,
      payload: { albumId: 'one', albumIds: ['one', 'two'] },
    });

    expect(result.succeeded).toEqual(['a', 'b']);
    expect(shouldRunDurably('add-to-album', DURABLE_BULK_THRESHOLD + 1, { albumIds: ['one', 'two'] })).toBe(false);
    await runBulkAction('remove-from-album', result.undo!.ids, { gateway: api, payload: result.undo!.payload });
    expect(api.removeAssetFromAlbum).toHaveBeenCalledWith({ id: 'one', bulkIdsDto: { ids: ['b'] } });
    expect(api.removeAssetFromAlbum).toHaveBeenCalledWith({ id: 'two', bulkIdsDto: { ids: ['a'] } });
  });

  it.each([{ albumId: 'one' }, { albumId: 'one', albumIds: ['one', 'two'] }])(
    'succeeds with nothing to undo when every item was already there: %o',
    async (payload) => {
      const api = gateway();
      vi.mocked(api.addAssetsToAlbum).mockImplementation(({ bulkIdsDto }) =>
        Promise.resolve(bulkIdsDto.ids.map((id) => ({ id, success: false, error: BulkIdErrorReason.Duplicate }))),
      );
      const result = await runBulkAction('add-to-album', ['a', 'b'], { gateway: api, payload });
      expect(result.succeeded).toEqual(['a', 'b']);
      expect(result.failed).toEqual([]);
      expect(result.undo).toBeUndefined();
    },
  );

  it('fails an item any album refused, and a failed undo stays failed', async () => {
    const api = gateway();
    vi.mocked(api.addAssetsToAlbum).mockImplementation(({ id, bulkIdsDto }) =>
      id === 'two'
        ? Promise.reject(new Error('gone'))
        : Promise.resolve(bulkIdsDto.ids.map((assetId) => ({ id: assetId, success: true }))),
    );
    const result = await runBulkAction('add-to-album', ['a', 'b'], {
      gateway: api,
      payload: { albumId: 'one', albumIds: ['one', 'two'] },
    });
    expect(result.succeeded).toEqual([]);
    expect(result.failed.map(({ id }) => id)).toEqual(['a', 'b']);

    vi.mocked(api.removeAssetFromAlbum)
      .mockResolvedValueOnce([{ id: 'a', success: false }])
      .mockResolvedValueOnce([{ id: 'a', success: true }]);
    const undone = await runBulkAction('remove-from-album', ['a'], {
      gateway: api,
      payload: { addedByAlbum: { one: ['a'], two: ['a'] } },
    });
    expect(api.removeAssetFromAlbum).toHaveBeenCalledTimes(2);
    expect(undone.failed.map(({ id }) => id)).toEqual(['a']);
  });
});
