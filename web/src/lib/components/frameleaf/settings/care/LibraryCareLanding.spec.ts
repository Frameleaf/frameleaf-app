import {
  createJob,
  getAlbumCleanupStatus,
  getAnalyticsReport,
  getAssetStatistics,
  getDateDoctorFindings,
  getDuplicateReviewSummary,
  getIdenticalFilesStatus,
  getQueue,
  getQueues,
  getIntegrityCheckRuns,
  getIntegrityOverview,
  getProcessingFailures,
  getLatestAlbumChangeRun,
  getLedgerSummary,
  getLivePhotoCandidates,
  getRotationSuggestions,
  getLocationScanStatus,
  getServerStatistics,
  getSummary,
  getUtilitiesSummary,
  IntegrityReport,
  ManualJobName,
  QueueName,
  updateQueue,
  type AdminConfigDto,
  type MediaHealthSummaryResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import LibraryCareLanding from '$lib/components/frameleaf/settings/care/LibraryCareLanding.svelte';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import { unusedFilesAccess } from '$lib/frameleaf/unused-files.svelte';
import en from '../../../../../../../i18n/en.json';

/**
 * Library care opens on the answer (FL-366): healthy, how many files need attention, or not checked
 * yet. A problem both scanners report is counted once, and a member sees only their own library.
 */
const user = vi.hoisted(() => ({ id: 'owner', isAdmin: true }));
const settings = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  createJob: vi.fn(),
  getProcessingFailures: vi.fn(),
  getAssetStatistics: vi.fn(),
  getDateDoctorFindings: vi.fn(),
  getIntegrityCheckRuns: vi.fn(),
  getIntegrityOverview: vi.fn(),
  getServerStatistics: vi.fn(),
  getDuplicateReviewSummary: vi.fn(),
  getSummary: vi.fn(),
  getAnalyticsReport: vi.fn(),
  getIdenticalFilesStatus: vi.fn(),
  getQueue: vi.fn(),
  getQueues: vi.fn(),
  updateQueue: vi.fn(),
  getUtilitiesSummary: vi.fn(),
  getLocationScanStatus: vi.fn(),
  getAlbumCleanupStatus: vi.fn(),
  getLatestAlbumChangeRun: vi.fn(),
  getLedgerSummary: vi.fn(),
  getLivePhotoCandidates: vi.fn(),
  getRotationSuggestions: vi.fn(),
  undoLatestAlbumChangeRun: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => ({
  ...(await original<object>()),
  getSystemConfigDraft: () => settings.store,
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user, authenticated: true, captureSession: () => () => true },
}));

const summary = (queues: Partial<MediaHealthSummaryResponseDto['queues']> = {}, finishedAt: string | null = null) =>
  ({
    queues: {
      missing: 0,
      missingVerified: 0,
      damagedConfirmed: 0,
      damagedSuspected: 0,
      damagedUnreadable: 0,
      unsupportedRaw: 0,
      duplicates: 0,
      importReview: null,
      enrichmentPending: 0,
      ...queues,
    },
    care: {},
    operation: null,
    runs: { missing: finishedAt ? { finishedAt } : null, corrupt: null },
    recent: [],
    recoveryAvailable: false,
  }) as unknown as MediaHealthSummaryResponseDto;

/** FL-520: the server's one source of findings, each file counted once. */
const reports = (missing = 0, damaged = 0, stray = 0) => ({
  missing,
  damaged,
  unreadable: 0,
  stray,
  rawToMatch: 0,
  unreachable: [],
  running: [],
  history: [],
});
const runs = (at: string | null) => ({
  [IntegrityReport.MissingFile]: at,
  [IntegrityReport.ChecksumMismatch]: at,
  [IntegrityReport.UntrackedFile]: at,
});
const hero = () => within(screen.getByRole('region', { name: en.frameleaf_carehome_hero_label }));

/** FL-416: the identical-files check an Immich import started. */
const importCheck = (overrides: Record<string, unknown> = {}) =>
  ({
    status: 'running',
    stage: 'scan',
    trigger: 'immich-import',
    startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    finishedAt: null,
    totalOriginals: 48_210,
    counts: {
      scanned: 35_278,
      upgraded: 0,
      registered: 0,
      linked: 57,
      photosMerged: 100,
      filesMovedToUnused: 120,
      bytesMovedToUnused: 2_300_000_000,
      orphansFound: 0,
      orphanDuplicates: 0,
      photosRecovered: 0,
      damaged: 0,
      problems: 0,
    },
    recovered: [],
    problems: [],
    ...overrides,
  }) as never;

const ledger = (missing = 0) => ({
  total: 24_968,
  states: { kept: 24_410 - missing, merged: 270, trashed: 96, removed: 192, missing },
  months: [],
});

describe('Library care landing (FL-366)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    user.isAdmin = true;
    settings.store = undefined;
    vi.mocked(getServerStatistics).mockResolvedValue({ photos: 900, videos: 100 } as never);
    vi.mocked(getAssetStatistics).mockResolvedValue({ images: 40, videos: 2, total: 42 });
    vi.mocked(getIdenticalFilesStatus).mockResolvedValue(
      importCheck({ trigger: 'manual', status: 'completed', finishedAt: new Date().toISOString() }),
    );
    vi.mocked(getQueue).mockResolvedValue({ isPaused: false } as never);
    vi.mocked(getQueues).mockResolvedValue([]);
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(null) as never);
    vi.mocked(getDateDoctorFindings).mockResolvedValue({ groups: [] } as never);
    vi.mocked(getAnalyticsReport).mockResolvedValue({ summary: { savedBytes: 3_200_000_000 } } as never);
    vi.mocked(getUtilitiesSummary).mockResolvedValue({ unusedFiles: null, unusedBytes: null } as never);
    vi.mocked(getLocationScanStatus).mockResolvedValue({ enabled: false, available: false, scan: null });
    vi.mocked(getAlbumCleanupStatus).mockResolvedValue({
      ready: true,
      checking: false,
      computedAt: null,
      suggestionCount: 0,
      apply: null,
    });
    vi.mocked(getLatestAlbumChangeRun).mockResolvedValue({ run: null });
    vi.mocked(getLedgerSummary).mockResolvedValue(ledger());
    unusedFilesAccess.reset();
    vi.mocked(getProcessingFailures).mockResolvedValue([]);
    vi.mocked(getLivePhotoCandidates).mockResolvedValue({ candidates: [], suggestionsEnabled: true, total: 0 });
    vi.mocked(getRotationSuggestions).mockResolvedValue({ items: [], total: 0, scanning: false });
  });

  it.each([
    [true, 0, 'Paused · 122 left'],
    [false, 2, '122 still to read'],
  ])(
    'never says all is read while photos wait to be recognised (FL-2108, paused: %s)',
    async (isPaused, active, says) => {
      vi.mocked(getSummary).mockResolvedValue(summary() as never);
      vi.mocked(getQueues).mockResolvedValue([
        {
          name: 'smartSearch',
          isPaused,
          hasUnfinishedWork: true,
          statistics: { active, waiting: 122 - active, completed: 0, failed: 0, delayed: 0, paused: 0 },
        } as never,
      ]);
      render(LibraryCareLanding);

      // the page's first answer and its row say the same
      expect(await screen.findAllByText(says)).toHaveLength(2);
      expect(screen.queryByText(en.frameleaf_carehome_reading_done)).not.toBeInTheDocument();
    },
  );

  it('says paused when the task that reads photo details is, whether its photos are queued yet or not (FL-2108)', async () => {
    const health = summary() as unknown as { queues: object };
    vi.mocked(getSummary).mockResolvedValue({
      ...health,
      queues: { ...health.queues, enrichmentPending: 122 },
    } as never);
    vi.mocked(getQueues).mockResolvedValue([
      {
        name: 'metadataExtraction',
        isPaused: true,
        hasUnfinishedWork: false,
        statistics: { active: 0, waiting: 0, completed: 0, failed: 0, delayed: 0, paused: 0 },
      } as never,
    ]);
    render(LibraryCareLanding);

    expect(await screen.findAllByText('Paused · 122 left')).toHaveLength(2);
  });

  it('offers the album cleanup review with what the last scan found', async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary() as never);
    vi.mocked(getAlbumCleanupStatus).mockResolvedValue({
      ready: true,
      checking: false,
      computedAt: null,
      suggestionCount: 7,
      apply: null,
    });
    render(LibraryCareLanding);
    expect(await screen.findByText('Album cleanup')).toBeInTheDocument();
    expect(await screen.findByText('7 albums have a suggestion')).toBeInTheDocument();
  });

  it('says it is reading the albums, not that there is nothing to suggest, while a new scan runs', async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary() as never);
    vi.mocked(getAlbumCleanupStatus).mockResolvedValue({
      ready: true,
      checking: true,
      computedAt: '2026-11-10T22:28:09.159Z',
      suggestionCount: 0,
      apply: null,
    });
    render(LibraryCareLanding);
    expect(await screen.findByText('Reading your albums')).toBeInTheDocument();
    expect(screen.queryByText('No suggestions right now')).not.toBeInTheDocument();
  });

  it('offers Undo beside the last cleanup', async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary() as never);
    vi.mocked(getLatestAlbumChangeRun).mockResolvedValue({
      run: {
        id: '0194d6a5-7a6e-7c2a-9cb4-0a1c2d3e4f50',
        kind: 'cleanup',
        status: 'done',
        createdAt: new Date().toISOString(),
        canUndo: true,
        summary: {},
      },
    } as never);
    render(LibraryCareLanding);
    expect(await screen.findByRole('button', { name: 'Undo last cleanup' })).toBeInTheDocument();
  });

  it('offers the optional paid photo location scan as one Place names row on the member’s landing page', async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getLocationScanStatus).mockResolvedValue({ enabled: true, available: true, scan: null });
    render(LibraryCareLanding);

    // As the prototype: the row says where the scan stands, and the scan itself is its own page.
    // FL-1807: Place names is a row of the Fix group.
    expect(await screen.findByRole('heading', { name: 'Fix' })).toBeInTheDocument();
    expect(await screen.findByText('Not run yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Estimate' })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Open Identify photo locations' }));
    expect(goto).toHaveBeenCalledWith(expect.stringContaining('section=location-scan'));
  });

  it("says when the only thing wrong is files Frameleaf couldn't process, and opens them (FL-862)", async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);
    vi.mocked(getProcessingFailures).mockResolvedValue([
      {
        assetId: '11111111-1111-4111-8111-111111111111',
        step: 'AssetGenerateThumbnails',
        cause: 'unreadable',
        attempts: 3,
        lastFailedAt: new Date().toISOString(),
        quarantinedAt: new Date().toISOString(),
        ownerId: 'u1',
        ownerName: 'Taylor',
        fileName: 'PANO_0042.JPG',
      } as never,
    ]);

    render(LibraryCareLanding);

    expect(await hero().findByText('1 file couldn’t be processed')).toBeInTheDocument();
    await fireEvent.click(hero().getByRole('button', { name: en.frameleaf_carehome_review_it }));
    expect(goto).toHaveBeenLastCalledWith(expect.stringContaining('section=couldnt-process'));
  });

  it('says the library is healthy, with how many files were checked', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);

    render(LibraryCareLanding);

    expect(await hero().findByText(en.frameleaf_carehome_hero_ok)).toBeInTheDocument();
    expect(hero().getByText(/All 1,000 photos and videos were on the drive/)).toBeInTheDocument();
    expect(getSummary).toHaveBeenCalledWith({ allAccounts: true });
  });

  it('does not say nothing is wrong when only XMP files are missing (FL-2465)', async () => {
    vi.mocked(getIntegrityOverview).mockResolvedValue({
      ...reports(96),
      missingKinds: { originals: 0, sidecars: 96, remakeable: 0 },
    } as never);
    render(LibraryCareLanding);

    expect(await screen.findByText('96 to look at')).toBeInTheDocument();
    expect(screen.queryByText('Nothing wrong')).toBeNull();
  });

  it('counts a missing file both scanners found once, and lists what needs attention', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary({ missing: 2, damagedConfirmed: 1 }));
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports(2, 1, 1) as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);

    render(LibraryCareLanding);

    expect(await hero().findByText('4 files need attention')).toBeInTheDocument();
    expect(screen.getByText('2 missing files')).toBeInTheDocument();
    expect(screen.getByText('1 damaged file')).toBeInTheDocument();
    expect(screen.getByText('1 file not in a library')).toBeInTheDocument();
  });

  it('says a library that was never checked is not checked yet, and can start a check', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(null) as never);
    vi.mocked(createJob).mockResolvedValue(undefined as never);

    render(LibraryCareLanding);

    // The answer and the files fact both say it.
    expect(await hero().findAllByText(en.frameleaf_carehome_hero_new)).toHaveLength(2);
    await fireEvent.click(hero().getByRole('button', { name: en.frameleaf_carehome_check_now }));
    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(3));
    expect(createJob).toHaveBeenCalledWith({ jobCreateDto: { name: ManualJobName.IntegrityMissingFiles } });
    expect(await screen.findByText(en.frameleaf_carehome_check_started)).toBeInTheDocument();
  });

  it('groups every tool under Fix, Tidy, Check and Automate, with no Tools list (FL-1807)', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);
    render(LibraryCareLanding);

    const rows = async (group: string) => {
      const section = await screen.findByRole('region', { name: group });
      return [...section.querySelectorAll(':scope li strong')].map((name) => name.textContent?.trim());
    };
    expect(await rows('Fix')).toEqual([
      'File checks',
      'Things to fix',
      'Sideways photos',
      'Fix locations',
      'Place names',
    ]);
    expect(await rows('Tidy')).toEqual(['Duplicates', 'Tidy up', 'Album cleanup', 'Large files']);
    expect(await rows('Check')).toEqual(['Nothing lost', 'Search and recognition progress']);
    expect(await rows('Automate')).toEqual(['Automations']);
    expect(screen.queryByRole('region', { name: 'Tools' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Open Automations' }));
    expect(goto).toHaveBeenLastCalledWith('/automations');
  });

  it("shows a member their own library, without the administrator's pages", async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary({}, new Date().toISOString()));

    render(LibraryCareLanding);

    expect(await hero().findByText(/All 42 of your photos and videos/)).toBeInTheDocument();
    expect(getSummary).toHaveBeenCalledWith({});
    expect(getIntegrityOverview).not.toHaveBeenCalled();
    expect(screen.queryByText(en.frameleaf_carehome_row_checks)).not.toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_carehome_row_fix)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.frameleaf_carehome_check_now })).not.toBeInTheDocument();
  });

  // FL-2053: the row said "Nothing to fix" while the Date & Time Doctor had findings for the member
  it("counts the reader's wrongly dated photos on Things to fix", async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary({}, new Date().toISOString()));
    const findings = Array.from({ length: 9 }, (_, index) => ({ assetId: `photo-${index}` }));
    vi.mocked(getDateDoctorFindings).mockResolvedValue({ groups: [{ findings }] } as never);

    render(LibraryCareLanding);

    const row = (await screen.findByText('9 waiting')).closest('li')!;
    expect(within(row).getByText(en.frameleaf_carehome_row_fix)).toBeInTheDocument();
  });

  // FL-2235: the row said "Nothing to fix" while the page it opens said "2 suggestions are waiting for you"
  it('counts the look-alike groups and Live Photo pairs Things to fix lists', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary({}, new Date().toISOString()));
    vi.mocked(getDuplicateReviewSummary).mockResolvedValue({ same: { groups: 0 }, alike: { groups: 2 } } as never);
    vi.mocked(getLivePhotoCandidates).mockResolvedValue({ candidates: [], suggestionsEnabled: true, total: 1 });

    render(LibraryCareLanding);

    const row = (await screen.findByText('3 waiting')).closest('li')!;
    expect(within(row).getByText(en.frameleaf_carehome_row_fix)).toBeInTheDocument();
  });

  it('leaves out Live Photo pairs while Frameleaf does not look for them (FL-2235)', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary({}, new Date().toISOString()));
    vi.mocked(getDuplicateReviewSummary).mockResolvedValue({ same: { groups: 0 }, alike: { groups: 0 } } as never);
    vi.mocked(getLivePhotoCandidates).mockResolvedValue({ candidates: [], suggestionsEnabled: false, total: 4 });

    render(LibraryCareLanding);

    const row = (await screen.findByText(en.frameleaf_carehome_row_fix_none)).closest('li')!;
    expect(within(row).getByText(en.frameleaf_carehome_row_fix)).toBeInTheDocument();
  });

  it('says nothing on Things to fix until every count it adds up has settled (FL-2235)', async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary({}, new Date().toISOString()));
    let answerPairs: (value: never) => void = () => {};
    vi.mocked(getLivePhotoCandidates).mockReturnValue(new Promise((resolve) => (answerPairs = resolve)));
    vi.mocked(getDuplicateReviewSummary).mockRejectedValue(new Error('unavailable'));

    render(LibraryCareLanding);

    expect(await hero().findByText(/All 42 of your photos and videos/)).toBeInTheDocument();
    const row = screen.getByText(en.frameleaf_carehome_row_fix).closest('li')!;
    expect(within(row).queryByText(en.frameleaf_carehome_row_fix_none)).not.toBeInTheDocument();

    // a failed look-alike read still settles; the row answers once the pairs arrive
    answerPairs({ candidates: [], suggestionsEnabled: true, total: 2 } as never);
    expect(await within(row).findByText('2 waiting')).toBeInTheDocument();
  });

  it('follows the unsaved Live Photo switch an administrator is editing, as Things to fix does (FL-2235)', async () => {
    const config = { libraryCare: { livePhotoRepair: true } } as unknown as AdminConfigDto;
    const store = new SystemConfigDraftStore(
      { config, revision: 'r1' },
      { defaults: config, load: vi.fn(), save: vi.fn() },
    ) as SystemConfigDraftStore & { draft: AdminConfigDto };
    store.draft.libraryCare!.livePhotoRepair = false;
    settings.store = store;
    vi.mocked(getSummary).mockResolvedValue(summary({}, new Date().toISOString()));
    vi.mocked(getDuplicateReviewSummary).mockResolvedValue({ same: { groups: 0 }, alike: { groups: 0 } } as never);
    vi.mocked(getLivePhotoCandidates).mockResolvedValue({ candidates: [], suggestionsEnabled: true, total: 4 });

    render(LibraryCareLanding);

    const row = (await screen.findByText(en.frameleaf_carehome_row_fix_none)).closest('li')!;
    expect(within(row).getByText(en.frameleaf_carehome_row_fix)).toBeInTheDocument();
  });

  it("sends a member's missing and damaged files and Review it to Damaged and missing files (FL-1338), Things to fix to its page", async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary({ missing: 2, damagedConfirmed: 1 }, new Date().toISOString()));
    const needs = '/user-settings?area=care&section=files&tab=needs';

    render(LibraryCareLanding);

    await fireEvent.click(await hero().findByRole('button', { name: en.frameleaf_carehome_review_it }));
    expect(goto).toHaveBeenLastCalledWith(needs);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_carehome_find_them }));
    expect(goto).toHaveBeenLastCalledWith(needs);
    const damaged = screen.getByText('1 damaged file').closest('li')!;
    await fireEvent.click(within(damaged).getByRole('button', { name: en.frameleaf_carehome_review }));
    expect(goto).toHaveBeenLastCalledWith(needs);
    // FL-1807: Things to fix is every account's way to Live Photo pairing and their file lists.
    await fireEvent.click(screen.getByRole('button', { name: 'Open Things to fix' }));
    expect(goto).toHaveBeenLastCalledWith(expect.stringContaining('section=repair'));
  });

  it('shows the check after an Immich import, with what it found, and pauses it (FL-416)', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);
    vi.mocked(getIdenticalFilesStatus).mockResolvedValue(importCheck());
    vi.mocked(updateQueue).mockResolvedValue({ isPaused: true } as never);

    render(LibraryCareLanding);

    const card = within(await screen.findByRole('region', { name: en.frameleaf_import_check_title }));
    expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '62');
    expect(card.getByText('35,278 of 48,210')).toBeInTheDocument();
    expect(card.getByText('157')).toBeInTheDocument();
    expect(card.getByText('2.3 GB')).toBeInTheDocument();
    expect(card.getByText(en.frameleaf_import_check_recovered_later)).toBeInTheDocument();
    expect(card.getByText('73%')).toBeInTheDocument();

    await fireEvent.click(card.getByRole('button', { name: en.frameleaf_import_check_pause }));
    expect(updateQueue).toHaveBeenCalledWith({
      name: QueueName.StorageTemplateMigration,
      queueUpdateDto: { isPaused: true },
    });
    expect(await card.findByRole('button', { name: en.frameleaf_import_check_resume })).toBeInTheDocument();
    expect(await screen.findByText(en.frameleaf_import_check_paused_said)).toBeInTheDocument();
  });

  it('leaves the card out when the latest check was not an import (FL-416)', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);

    render(LibraryCareLanding);

    expect(await hero().findByText(en.frameleaf_carehome_hero_ok)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: en.frameleaf_import_check_title })).toBeNull();
    expect(await screen.findByText('Identical files stored once · 3.2 GB saved')).toBeInTheDocument();
  });

  it('makes no claim about identical files before a check, and counts the groups the review lists (FL-2130)', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);
    vi.mocked(getIdenticalFilesStatus).mockResolvedValue(importCheck({ status: 'never-run' }));
    vi.mocked(getDuplicateReviewSummary).mockResolvedValue({ same: { groups: 1 }, alike: { groups: 1 } } as never);
    render(LibraryCareLanding);

    expect(await screen.findByText(en.frameleaf_dupes_not_checked)).toBeInTheDocument();
    // FL-2321: one copy of the same photo and one look-alike group, as Duplicate review's tabs show them
    expect(await screen.findByText('1 same-photo group and 1 look-alike group to review')).toBeInTheDocument();
    expect(screen.queryByText('2 look-alike groups to review')).not.toBeInTheDocument();
    expect(screen.queryByText(/Identical files stored once/)).not.toBeInTheDocument();
  });

  it('offers Nothing lost to everyone, and says when something can’t be accounted for (FL-940)', async () => {
    user.isAdmin = false;
    vi.mocked(getSummary).mockResolvedValue(summary());
    const { unmount } = render(LibraryCareLanding);
    expect(await screen.findByText('All 24,968 accounted for')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: `Open ${en.frameleaf_ledger_title}` }));
    expect(goto).toHaveBeenCalledWith(expect.stringContaining('nothing-lost'));
    unmount();

    vi.mocked(getLedgerSummary).mockResolvedValue(ledger(3));
    render(LibraryCareLanding);
    expect(await screen.findByText('3 can’t be accounted for')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_ledger_row_note_missing)).toBeInTheDocument();
  });

  it('lists Unused files under Tidy for the server owner only (FL-416)', async () => {
    vi.mocked(getSummary).mockResolvedValue(summary());
    vi.mocked(getIntegrityOverview).mockResolvedValue(reports() as never);
    vi.mocked(getIntegrityCheckRuns).mockResolvedValue(runs(new Date().toISOString()) as never);

    const { unmount } = render(LibraryCareLanding);
    expect(await hero().findByText(en.frameleaf_carehome_hero_ok)).toBeInTheDocument();
    await waitFor(() => expect(getUtilitiesSummary).toHaveBeenCalled());
    expect(screen.queryByText(en.frameleaf_unused_title)).toBeNull();
    unmount();

    unusedFilesAccess.reset();
    vi.mocked(getUtilitiesSummary).mockResolvedValue({ unusedFiles: 277, unusedBytes: 4_500_000_000 } as never);
    render(LibraryCareLanding);
    expect(await screen.findByText(en.frameleaf_unused_title)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Open Unused files' }));
    expect(goto).toHaveBeenLastCalledWith(expect.stringContaining('section=unused-files'));
  });
});
