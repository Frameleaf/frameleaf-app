import {
  ICloudMediaTypesFilter,
  ICloudQuietHoursMode,
  ICloudReviewKind,
  ICloudSyncOrder,
  MediaOperationStatus,
  type ICloudConnectionResponseDto,
  type ICloudSyncRunDto,
} from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  GB,
  formatTransferBytes,
  formatTransferEta,
  formatTransferRate,
  icloudAccountLocked,
  icloudAuthStep,
  icloudDraft,
  icloudDraftProblems,
  icloudDraftUpdate,
  icloudErrorKey,
  icloudLibraryTotals,
  icloudRemovable,
  icloudReviewReasonKey,
  icloudRunControls,
  icloudRunProgress,
  icloudSharedKey,
  icloudStatus,
  icloudSummary,
  icloudTransferPercent,
  icloudWeeklyConsentIsCurrent,
  toggleLibrary,
} from '$lib/frameleaf/icloud-sync';

it('retires a weekly consent choice on account, connection or presentation replacement', () => {
  const origin = { ownerId: 'owner', connectionId: 'connection', generation: 1 };
  expect(icloudWeeklyConsentIsCurrent(origin, { ...origin })).toBe(true);
  expect(icloudWeeklyConsentIsCurrent(origin, { ...origin, ownerId: 'other' })).toBe(false);
  expect(icloudWeeklyConsentIsCurrent(origin, { ...origin, connectionId: 'other' })).toBe(false);
  expect(icloudWeeklyConsentIsCurrent(origin, { ...origin, generation: 2 })).toBe(false);
});

const run = (overrides: Partial<ICloudSyncRunDto> = {}): ICloudSyncRunDto => ({
  id: '0195e2a0-0000-7000-8000-000000000001',
  status: MediaOperationStatus.Rendering,
  progress: 40,
  processedUnits: 4,
  totalUnits: 10,
  retrying: false,
  waiting: false,
  pauseRequested: false,
  errorCode: null,
  startedAt: '2026-09-23T10:00:00.000Z',
  finishedAt: null,
  createdAt: '2026-09-23T10:00:00.000Z',
  ...overrides,
});

const connection = (overrides: Partial<ICloudConnectionResponseDto> = {}): ICloudConnectionResponseDto => ({
  id: '00000000-0000-4000-8000-000000000001',
  label: 'Personal iCloud',
  state: 'connected',
  authenticated: true,
  lastError: null,
  nextRunAt: null,
  counts: {},
  run: null,
  config: {
    libraries: [],
    albums: [],
    includeEdits: true,
    includeHidden: false,
    recoverExternalAsManaged: false,
    intervalHours: 24,
    automatic: true,
    concurrency: 1,
    stagingBytes: 20 * GB,
  },
  ...overrides,
});

describe('icloudSharedKey', () => {
  it('names what a Shared Album line says, and nothing for other albums (FL-1956)', () => {
    expect(icloudSharedKey('made')).toBe('frameleaf_album_icloud_shared_made');
    expect(icloudSharedKey('joined')).toBe('frameleaf_album_icloud_shared_joined');
    expect(icloudSharedKey('ended')).toBe('frameleaf_album_icloud_shared_ended');
    expect(icloudSharedKey(undefined)).toBeUndefined();
    expect(icloudSharedKey('other')).toBeUndefined();
  });
});

describe('icloudStatus', () => {
  it('reads the account first, then the run', () => {
    expect(icloudStatus(connection({ state: 'paused', authenticated: false }))).toBe('not-connected');
    expect(icloudStatus(connection({ state: 'awaiting-2fa' }))).toBe('awaiting-code');
    expect(icloudStatus(connection({ state: 'reauthentication-required' }))).toBe('sign-in-again');
    expect(icloudStatus(connection({ state: 'error', run: run() }))).toBe('needs-attention');
    expect(icloudStatus(connection())).toBe('connected');
    expect(icloudStatus(connection({ run: run() }))).toBe('syncing');
    expect(icloudStatus(connection({ run: run({ pauseRequested: true }) }))).toBe('pausing');
    expect(icloudStatus(connection({ run: run({ status: MediaOperationStatus.Queued, waiting: true }) }))).toBe(
      'waiting',
    );
    expect(icloudStatus(connection({ run: run({ status: MediaOperationStatus.Queued, retrying: true }) }))).toBe(
      'retrying',
    );
    expect(icloudStatus(connection({ run: run({ status: MediaOperationStatus.Completed }) }))).toBe('completed');
  });
});

describe('icloudAuthStep', () => {
  it('asks only for the step the server says is next', () => {
    expect(icloudAuthStep(connection({ state: 'paused', authenticated: false }))).toBe('sign-in');
    expect(icloudAuthStep(connection({ state: 'awaiting-2fa' }))).toBe('code');
    expect(icloudAuthStep(connection({ state: 'awaiting-device-approval' }))).toBe('approval');
    expect(icloudAuthStep(connection())).toBe('connected');
    expect(icloudAuthStep(connection({ state: 'reauthentication-required' }))).toBe('sign-in');
    expect(icloudAuthStep(connection({ state: 'disconnected', authenticated: false }))).toBe('sign-in');
  });
});

it('knows an account Apple locked from one that only needs a new sign-in', () => {
  const locked = { lastError: 'account_locked' };
  expect(icloudAccountLocked(connection({ ...locked, state: 'reauthentication-required' }))).toBe(true);
  // the server keeps the lock across a disconnect and still asks for the confirmation
  expect(icloudAccountLocked(connection({ ...locked, state: 'disconnected' }))).toBe(true);
  expect(icloudAccountLocked(connection({ state: 'reauthentication-required' }))).toBe(false);
  expect(icloudErrorKey('account_locked')).toBe('frameleaf_icloud_error_account_locked');
});

describe('icloudRunControls', () => {
  it('offers Sync now only to a connected account with nothing running', () => {
    expect(icloudRunControls(connection()).syncNow).toBe(true);
    expect(icloudRunControls(connection({ run: run() })).syncNow).toBe(false);
    expect(icloudRunControls(connection({ state: 'awaiting-2fa' })).syncNow).toBe(false);
  });

  it('pauses a running run, resumes a paused one and never both', () => {
    expect(icloudRunControls(connection({ run: run() }))).toMatchObject({ pause: true, resume: false, cancel: true });
    expect(icloudRunControls(connection({ run: run({ status: MediaOperationStatus.Paused }) }))).toMatchObject({
      pause: false,
      resume: true,
      cancel: true,
    });
    expect(icloudRunControls(connection({ run: run({ pauseRequested: true }) }))).toMatchObject({
      pause: false,
      resume: true,
    });
  });

  it('retries a failed or cancelled run, and never beside a running one', () => {
    expect(icloudRunControls(connection({ run: run({ status: MediaOperationStatus.Failed }) })).retry).toBe(true);
    expect(icloudRunControls(connection({ run: run({ status: MediaOperationStatus.Cancelled }) })).retry).toBe(true);
    expect(icloudRunControls(connection({ state: 'error' })).retry).toBe(true);
    expect(icloudRunControls(connection({ run: run() }))).toMatchObject({ retry: false, rescan: false });
    expect(icloudRunControls(connection({ run: run({ status: MediaOperationStatus.Completed }) })).retry).toBe(false);
  });
});

describe('icloudRunProgress', () => {
  it('shows no bar until something is counted', () => {
    expect(icloudRunProgress(run({ totalUnits: null, progress: 0 }))).toBeNull();
    expect(icloudRunProgress(run())).toBe(40);
    expect(icloudRunProgress(run({ status: MediaOperationStatus.Completed, totalUnits: null }))).toBe(100);
  });

  it('tracks the displayed library totals so the bar matches the headline count', () => {
    const active = run({ progress: 70, processedUnits: 266_000, totalUnits: 380_000 });
    const listing = icloudLibraryTotals(
      {
        libraryPhotos: 200,
        libraryVideos: 50,
        libraryHidden: 0,
        libraryItemsFound: 125,
        libraryItemsHere: 10,
        libraryListing: 1,
      },
      active,
    );
    expect(icloudRunProgress(active, listing)).toBe(50);

    const importing = icloudLibraryTotals(
      {
        libraryPhotos: 200,
        libraryVideos: 50,
        libraryHidden: 0,
        libraryItemsFound: 250,
        libraryItemsHere: 50,
        libraryListing: 0,
      },
      active,
    );
    expect(icloudRunProgress(active, importing)).toBe(20);
  });
});

describe('icloudLibraryTotals (FL-1955)', () => {
  const totals = {
    libraryPhotos: 100,
    libraryVideos: 20,
    libraryHidden: 3,
    libraryItemsFound: 40,
    libraryItemsHere: 10,
  };

  it('shows nothing without totals from iCloud', () => {
    expect(icloudLibraryTotals({}, run())).toBeNull();
    expect(icloudLibraryTotals({ ...totals, libraryVideos: -1 }, run())).toBeNull();
  });

  it('counts photos found while the sync is still listing, then photos here', () => {
    expect(icloudLibraryTotals({ ...totals, libraryListing: 1 }, run())).toEqual({
      photos: 100,
      videos: 20,
      hidden: 3,
      total: 123,
      done: 40,
      found: true,
    });
    expect(icloudLibraryTotals({ ...totals, libraryListing: 0 }, run())).toMatchObject({ done: 10, found: false });
    // a finished or stopped run only ever says how many are here
    const finished = run({ status: MediaOperationStatus.Completed });
    expect(icloudLibraryTotals({ ...totals, libraryListing: 1 }, finished)).toMatchObject({ done: 10, found: false });
  });

  it('never counts past the total', () => {
    expect(icloudLibraryTotals({ ...totals, libraryItemsHere: 125 }, run())?.done).toBe(123);
  });

  it('uses actual listed items when Apple count index under-reports the library', () => {
    const underReported = {
      libraryPhotos: 208_468,
      libraryVideos: 29_612,
      libraryHidden: 19_565,
      libraryItemsFound: 340_689,
      libraryItemsHere: 271_143,
      libraryListing: 0,
    };
    const result = icloudLibraryTotals(underReported, run());
    expect(result).toEqual({
      photos: 208_468,
      videos: 29_612,
      hidden: 19_565,
      total: 340_689,
      done: 271_143,
      found: false,
    });
    expect(icloudRunProgress(run(), result)).toBe(80);
  });
});

describe('icloudRemovable (FL-2305)', () => {
  it('lets a connection that never signed in be removed, but not one with a session or mid sign-in', () => {
    expect(icloudRemovable({ state: 'paused', authenticated: false })).toBe(true);
    expect(icloudRemovable({ state: 'disconnected', authenticated: false })).toBe(true);
    expect(icloudRemovable({ state: 'paused', authenticated: true })).toBe(false);
    expect(icloudRemovable({ state: 'authenticating', authenticated: false })).toBe(false);
  });
});

describe('sync preferences', () => {
  it('validates the design’s bounds', () => {
    const draft = icloudDraft(connection());
    expect(icloudDraftProblems(draft)).toEqual([]);
    expect(
      icloudDraftProblems({ ...draft, label: ' ', intervalHours: '0', concurrency: '101', stagingGb: '0.0001' }),
    ).toEqual(['label', 'interval', 'concurrency', 'staging']);
    expect(icloudDraftProblems({ ...draft, intervalHours: '1.5' })).toEqual(['interval']);
    // FL-2305: the floor is the round 0.01 GB the message names, not a raw 1 MiB (0.001049 GB).
    expect(icloudDraftProblems({ ...draft, stagingGb: '0.01' })).toEqual([]);
    expect(icloudDraftProblems({ ...draft, stagingGb: '0.009' })).toEqual(['staging']);
    expect(icloudDraftProblems({ ...draft, librariesAll: false, libraries: [] })).toEqual(['libraries']);
    expect(icloudDraftProblems({ ...draft, startDate: '2026-05-10', endDate: '2026-05-01' })).toEqual(['dateRange']);
    expect(icloudDraftProblems({ ...draft, maxFileSizeMb: '0' })).toEqual(['maxFileSize']);
    expect(icloudDraftProblems({ ...draft, quietHoursEnabled: true, quietHoursStartHour: '25' })).toEqual([
      'quietHours',
    ]);
  });

  it('round-trips syncOrder, filters, and quietHours in icloudDraftUpdate', () => {
    const current = connection();
    const draft = {
      ...icloudDraft(current),
      syncOrder: ICloudSyncOrder.NewestFirst,
      mediaTypes: ICloudMediaTypesFilter.Photos,
      startDate: '2025-01-01',
      endDate: '2025-12-31',
      maxFileSizeMb: '500',
      quietHoursEnabled: true,
      quietHoursMode: ICloudQuietHoursMode.Throttle,
      quietHoursStartHour: '8',
      quietHoursEndHour: '22',
      quietHoursTimezone: 'America/Chicago',
      quietHoursThrottleMbps: '25',
    };
    expect(icloudDraftProblems(draft)).toEqual([]);
    expect(icloudDraftUpdate(draft, current).config).toMatchObject({
      syncOrder: ICloudSyncOrder.NewestFirst,
      mediaTypes: ICloudMediaTypesFilter.Photos,
      startDate: '2025-01-01',
      endDate: '2025-12-31',
      maxFileSizeMb: 500,
      quietHours: {
        enabled: true,
        startHour: 8,
        endHour: 22,
        timezone: 'America/Chicago',
        mode: ICloudQuietHoursMode.Throttle,
        throttleMbps: 25,
      },
    });
  });

  it('keeps "all libraries" as the server’s empty list and makes a partial choice explicit', () => {
    const draft = icloudDraft(connection());
    const partial = toggleLibrary(draft, 'shared', ['personal', 'shared']);
    expect(partial).toMatchObject({ librariesAll: false, libraries: ['personal'] });
    expect(toggleLibrary(partial, 'shared', ['personal', 'shared'])).toMatchObject({
      librariesAll: true,
      libraries: [],
    });
    const none = toggleLibrary(partial, 'personal', ['personal', 'shared']);
    expect(icloudDraftProblems(none)).toContain('libraries');
  });

  it('keeps the exact staging bytes unless the budget was changed, and drops albums of unselected libraries', () => {
    const current = connection({ config: { ...connection().config, stagingBytes: 20 * GB + 7 } });
    const draft = {
      ...icloudDraft(current),
      librariesAll: false,
      libraries: ['personal'],
      albums: ['personal:a', 'shared:b', 'SharedCollection-C:collection'],
    };
    const inventory = {
      albums: [
        { id: 'personal:a', libraryId: 'personal', name: 'A', parentId: null },
        { id: 'shared:b', libraryId: 'shared', name: 'B', parentId: null },
        // FL-1956: a Shared Album has no library, so it is kept whatever libraries are chosen
        {
          id: 'SharedCollection-C:collection',
          libraryId: 'SharedCollection-C',
          name: 'C',
          parentId: null,
          shared: 'joined',
        },
      ],
    };
    const update = icloudDraftUpdate(draft, current, inventory);
    expect(update.config?.stagingBytes).toBe(20 * GB + 7);
    expect(update.config?.libraries).toEqual(['personal']);
    expect(update.config?.albums).toEqual(['personal:a', 'SharedCollection-C:collection']);
    expect(icloudDraftUpdate({ ...draft, stagingGb: '2' }, current).config?.stagingBytes).toBe(2 * GB);
    expect(icloudDraftUpdate({ ...draft, maxBandwidthMbps: '250' }, current).config?.maxBandwidthMbps).toBe(250);
    expect(icloudDraftUpdate({ ...draft, maxBandwidthMbps: '' }, current).config?.maxBandwidthMbps).toBeNull();
    expect(icloudDraftUpdate(draft, current).config).not.toHaveProperty('importPeopleNames');
    expect(icloudDraftUpdate({ ...draft, importPeopleNames: true }, current).config?.importPeopleNames).toBe(true);
    expect(
      icloudDraftUpdate({ ...draft, loadedImportPeopleNames: true, importPeopleNames: false }, current).config
        ?.importPeopleNames,
    ).toBe(false);
    expect(icloudDraftProblems({ ...draft, maxBandwidthMbps: '0' })).toContain('bandwidth');
    expect(icloudDraftProblems({ ...draft, maxBandwidthMbps: '10001' })).toContain('bandwidth');
    expect(icloudDraftProblems({ ...draft, maxBandwidthMbps: '250' })).toEqual([]);
  });

  // FL-2335: the server's default budget is 20 GiB, which is 21.47483648 decimal GB
  it('shows the staging budget to 0.01 GB, and keeps the exact bytes when it is left alone', () => {
    const current = connection({ config: { ...connection().config, stagingBytes: 20 * 1024 ** 3 } });
    const draft = icloudDraft(current);
    expect(draft.stagingGb).toBe('21.47');
    expect(icloudDraftProblems(draft)).toEqual([]);
    expect(icloudDraftUpdate(draft, current).config?.stagingBytes).toBe(20 * 1024 ** 3);
    expect(icloudDraftUpdate({ ...draft, stagingGb: '21.5' }, current).config?.stagingBytes).toBe(21.5 * GB);
    expect(icloudDraft(connection({ config: { ...connection().config, stagingBytes: 1024 ** 2 } })).stagingGb).toBe(
      '0.01',
    );
  });

  it('formats live byte-level transfer progress and throughput cleanly', () => {
    expect(formatTransferBytes(0)).toBe('0 B');
    expect(formatTransferBytes(500)).toBe('500 B');
    expect(formatTransferBytes(12_400_000_000)).toBe('12.4 GB');
    expect(formatTransferRate(85_200_000)).toBe('85.2 MB/s');
    expect(formatTransferEta(null)).toBe('');
    expect(formatTransferEta(0)).toBe('');
    expect(formatTransferEta(25)).toBe('< 1m');
    expect(formatTransferEta(600)).toBe('10m');
    expect(formatTransferEta(7500)).toBe('2h 5m');
    expect(formatTransferEta(97_200)).toBe('1d 3h');
    expect(icloudTransferPercent({ bytesReceived: 25_000, expectedSize: 100_000 })).toBe(25);
    expect(icloudTransferPercent({ bytesReceived: 0, expectedSize: 0 })).toBeNull();
  });
});

describe('reconciliation', () => {
  it('summarises only what the server counted', () => {
    expect(
      icloudSummary({
        imported: 128,
        reused: 42,
        'needs-review': 3,
        unsupported: 1,
        'preserve-trashed': 2,
        'repaired-missing': 1,
        source_removed: 5,
      }),
    ).toMatchObject({ imported: 128, matched: 42, review: 3, skipped: 3, repaired: 1, sourceRemoved: 5 });
    expect(icloudSummary({})).toMatchObject({ imported: 0, matched: 0, review: 0, skipped: 0 });
  });

  it('explains findings and sends Live Photo pairs to their review', () => {
    expect(icloudReviewReasonKey({ kind: ICloudReviewKind.Review, reason: 'live_photo_identity_conflict' })).toBe(
      'frameleaf_icloud_reason_live_photo',
    );
    expect(icloudReviewReasonKey({ kind: ICloudReviewKind.SourceRemoved, reason: null })).toBe(
      'frameleaf_icloud_reason_source_removed',
    );
    expect(icloudReviewReasonKey({ kind: ICloudReviewKind.Failed, reason: 'something_new' })).toBe(
      'frameleaf_icloud_reason_kind_failed',
    );
  });

  it('turns a server code into a message, and anything unknown into a general one', () => {
    expect(icloudErrorKey('rate_limited')).toBe('frameleaf_icloud_error_rate_limited');
    expect(icloudErrorKey('icloud_transport_timeout')).toBe('frameleaf_icloud_error_provider_unavailable');
    expect(icloudErrorKey('provider said something private')).toBe('frameleaf_icloud_error_generic');
    expect(icloudErrorKey(undefined)).toBe('frameleaf_icloud_error_generic');
  });
});
