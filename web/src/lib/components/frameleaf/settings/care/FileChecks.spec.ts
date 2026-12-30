import {
  FoundFileOutcome,
  IntegrityCheckOneResult,
  IntegrityCheckOutcome,
  IntegrityFindingKind,
  IntegrityReport,
  IntegrityReportFileKind,
  IntegrityUnreachableFolderKind,
  type AdminConfigDto,
  type IntegrityOverviewResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import en from '../../../../../../../i18n/en.json';
import FileChecks from './FileChecks.svelte';

const draft = vi.hoisted(() => ({ store: undefined as unknown }));
const confirmFrameleaf = vi.hoisted(() => vi.fn());

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/user-settings?area=care') } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { configFile: false } },
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: (...args: unknown[]) => confirmFrameleaf(...args) }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => ({
  ...(await original<object>()),
  requireSystemConfigDraft: () => draft.store,
  getSystemConfigDraft: () => draft.store,
}));

const config = () =>
  ({
    integrityChecks: {
      missingFiles: { enabled: true, cronExpression: '0 03 * * *' },
      untrackedFiles: { enabled: true, cronExpression: '0 03 * * *' },
      checksumFiles: { enabled: true, cronExpression: '0 03 * * *', timeLimit: 3_600_000, percentageLimit: 1 },
    },
    libraryCare: {
      healthScan: true,
      healthScanCronExpression: '0 02 * * *',
      checksumScan: true,
      integrityAudit: true,
      livePhotoRepair: true,
      rawRecovery: true,
      duplicateReview: true,
      incrementalEnrichment: true,
      manualMetadata: true,
      autoRepair: true,
      askPhones: true,
    },
  }) as unknown as AdminConfigDto;

const newStore = () => {
  const store = new SystemConfigDraftStore(
    { config: config(), revision: 'r1' },
    { defaults: config(), load: vi.fn(), save: vi.fn() },
  ) as SystemConfigDraftStore & { draft: AdminConfigDto };
  draft.store = store;
  return store;
};

const idle = {
  hasUnfinishedWork: false,
  statistics: { active: 0, waiting: 0, delayed: 0, paused: 0, completed: 0, failed: 0 },
} as never;

const counts = (missing = 0, damaged = 0, stray = 0) => ({
  missing_file: missing,
  checksum_mismatch: damaged,
  untracked_file: stray,
});
const ran = '2026-10-14T09:40:00.000Z';
const paths = (type: IntegrityReport, list: string[]) =>
  sdkMock.getIntegrityReport.mockImplementation(({ $type }) =>
    Promise.resolve({
      items:
        $type === type
          ? list.map((path, index) => ({
              id: `f${index}`,
              path,
              assetId: null,
              type,
              originalFileName: null,
              fileKind: IntegrityReportFileKind.Photo,
              ownerId: null,
              ownerName: null,
              viewable: true,
            }))
          : [],
    }),
  );

const overview = (value: Partial<IntegrityOverviewResponseDto> = {}): IntegrityOverviewResponseDto => ({
  missing: 0,
  // together the kinds are every missing file
  missingKinds: { originals: value.missing ?? 0, sidecars: 0, remakeable: 0 },
  damaged: 0,
  unreadable: 0,
  stray: 0,
  rawToMatch: 0,
  unreachable: [],
  running: [],
  history: [],
  ...value,
});

const hero = () => within(screen.getByRole('region', { name: 'File check status' }));

describe('File checks (FL-366)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts());
    sdkMock.getIntegrityCheckRuns.mockResolvedValue({ missing_file: ran, checksum_mismatch: ran, untracked_file: ran });
    sdkMock.getIntegrityReport.mockResolvedValue({ items: [] });
    sdkMock.getSummary.mockResolvedValue({ recoveryAvailable: false } as never);
    sdkMock.getQueue.mockResolvedValue(idle);
    // the shared counts hold at least what these checks' own reports say
    sdkMock.getIntegrityOverview.mockImplementation(async () => {
      const reports = await sdkMock.getIntegrityReportSummary();
      return overview({
        missing: reports.missing_file,
        damaged: reports.checksum_mismatch,
        stray: reports.untracked_file,
      });
    });
    confirmFrameleaf.mockResolvedValue(false);
  });

  it('opens on "Not checked yet" when no check has run, never "Not recorded"', async () => {
    sdkMock.getIntegrityCheckRuns.mockResolvedValue({
      missing_file: null,
      checksum_mismatch: null,
      untracked_file: null,
    });
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Not checked yet' })).toBeInTheDocument();
    expect(hero().getByText(/The first check runs tonight/)).toBeInTheDocument();
    expect(screen.queryByText(/Not recorded/)).not.toBeInTheDocument();
  });

  it('says every file is present and undamaged, with when it was last checked', async () => {
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Every file is present and undamaged' })).toBeInTheDocument();
    expect(hero().getByText(/when last checked/)).toBeInTheDocument();
    expect(screen.getByText('None missing')).toBeInTheDocument();
  });

  it('clears the list without touching a file, and offers no way to move the list to Trash (FL-2465)', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(1, 1, 0));
    paths(IntegrityReport.MissingFile, ['/photos/library/taylor/2025/VID_0412.MOV']);
    sdkMock.clearIntegrityReports.mockResolvedValue({ cleared: 1 });
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: '2 files need attention' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '1 missing file' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '1 damaged file' })).toBeInTheDocument();
    expect(screen.getByText('VID_0412.MOV')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Trash/ })).toBeNull();

    await fireEvent.click(screen.getAllByRole('button', { name: 'Clear this list' })[0]);
    expect(sdkMock.clearIntegrityReports).toHaveBeenCalledWith({ $type: IntegrityReport.MissingFile });
    expect(confirmFrameleaf).not.toHaveBeenCalled();
    expect(sdkMock.createJob).not.toHaveBeenCalled();
  });

  describe('FL-2465: missing files by kind', () => {
    const kinds = (originals: number, sidecars: number, remakeable: number, rest = {}) => {
      const missing = originals + sidecars + remakeable;
      sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(missing));
      sdkMock.getIntegrityOverview.mockResolvedValue(
        overview({ missing, missingKinds: { originals, sidecars, remakeable }, ...rest }),
      );
      newStore();
      render(FileChecks, { pollMs: 60_000 });
    };
    const missingCheck = () =>
      within(
        screen
          .getAllByRole('listitem')
          .find((item) => within(item).queryByRole('switch', { name: 'Look for Missing files' }))!,
      );

    it('says how many photos are missing, and sets the rest apart', async () => {
      kinds(3204, 96, 2712);

      expect(await hero().findByRole('heading', { name: '3,204 photos and videos are missing' })).toBeInTheDocument();
      expect(
        hero().getByText(/Another 2,808 missing files are not photos, and no picture was lost with them\./),
      ).toBeInTheDocument();

      const section = within(screen.getByRole('region', { name: 'Missing Files' }));
      const rows = section.getAllByRole('listitem').map((row) => row.textContent);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatch(/3,204 photos and videos.*Missing/s);
      expect(rows[1]).toMatch(/96 XMP files.*No picture lost/s);
      expect(rows[2]).toMatch(/2,712 files Frameleaf can make again.*Nothing lost/s);
      expect(section.queryByRole('button', { name: /Trash|Compare/ })).toBeNull();
      expect(section.getByRole('button', { name: 'Make them again' })).toBeInTheDocument();

      expect(missingCheck().getByText('3,204 found')).toBeInTheDocument();
      expect(missingCheck().getByText('And 2,808 other files')).toBeInTheDocument();
    });

    it('does not say a photo is missing when only XMP files are, and still lists them', async () => {
      kinds(0, 96, 0);

      expect(await hero().findByRole('heading', { name: 'Every photo is present and undamaged' })).toBeInTheDocument();
      expect(hero().getByText(/96 missing files are not photos/)).toBeInTheDocument();

      const section = within(screen.getByRole('region', { name: 'Missing Files' }));
      expect(section.getAllByRole('listitem')).toHaveLength(1);
      expect(section.getByText('96 XMP files')).toBeInTheDocument();
      expect(section.getByRole('button', { name: 'Clear this list' })).toBeInTheDocument();
      expect(section.queryByRole('button', { name: 'See the missing photos' })).toBeNull();
      // a restore brings back originals only, so there is nothing for it to do here
      expect(section.queryByRole('button', { name: 'Restore from a backup' })).toBeNull();

      expect(missingCheck().getByText('None missing')).toBeInTheDocument();
      expect(missingCheck().getByText('And 96 other files')).toBeInTheDocument();
    });

    it('never says no file is missing beside other missing files when a photo is damaged', async () => {
      kinds(0, 96, 0, { damaged: 5 });

      expect(await hero().findByRole('heading', { name: '5 files need attention' })).toBeInTheDocument();
      expect(hero().getByText(/^96 missing files are not photos/)).toBeInTheDocument();
      expect(hero().queryByText(/No file is missing/)).toBeNull();
    });

    it('keeps the plain list when every missing file is an original', async () => {
      kinds(1, 0, 0);
      expect(await screen.findByRole('heading', { name: '1 missing file' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Missing Files' })).toBeNull();
    });

    it('does not split while a drive is unplugged, and says nothing about Trash', async () => {
      kinds(900, 4, 300, {
        unreachable: [
          {
            kind: IntegrityUnreachableFolderKind.Library,
            name: 'Taylor’s 2024 photos',
            path: '/mnt/2024',
            missing: 1204,
          },
        ],
      });
      expect(await screen.findByRole('heading', { name: '1,204 missing files' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Missing Files' })).toBeNull();
      expect(screen.getByText(/Until then the photos stay in your library and in their albums\./)).toBeInTheDocument();
      expect(missingCheck().getByText('1,204 found')).toBeInTheDocument();
      expect(screen.queryByText(/Trash/)).toBeNull();
    });

    it('falls back to the checks’ own list when the counts cannot be read', async () => {
      sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(7));
      sdkMock.getIntegrityOverview.mockRejectedValue(new Error('away'));
      newStore();
      render(FileChecks, { pollMs: 60_000 });
      expect(await hero().findByRole('heading', { name: '7 files need attention' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: '7 missing files' })).toBeInTheDocument();
    });
  });

  it('removes one finding from the list without touching its file', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(2, 0, 0));
    paths(IntegrityReport.MissingFile, ['/data/upload/a/IMG_1.JPG', '/data/upload/a/IMG_2.JPG']);
    sdkMock.dismissIntegrityReport.mockResolvedValue(undefined as never);
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('button', { name: 'Remove IMG_1.JPG from the list' }));
    expect(sdkMock.dismissIntegrityReport).toHaveBeenCalledWith({ id: 'f0' });
    expect(sdkMock.deleteIntegrityReport).not.toHaveBeenCalled();
  });

  it('says a drive is unplugged when the server cannot reach the folder the missing files are in (FL-520)', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(12));
    sdkMock.getIntegrityOverview.mockResolvedValue(
      overview({
        missing: 12,
        unreachable: [
          {
            kind: IntegrityUnreachableFolderKind.Library,
            name: 'Taylor’s 2024 photos',
            path: '/mnt/2024',
            missing: 12,
          },
        ],
      }),
    );
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: '12 files can’t be found' })).toBeInTheDocument();
    expect(hero().getByText(/Nothing has been removed from your library/)).toBeInTheDocument();
    expect(screen.getByText('Check the drive before anything else')).toBeInTheDocument();
    expect(screen.getByText('Folder can’t be reached')).toBeInTheDocument();
    expect(screen.getAllByText(/Taylor’s 2024 photos/).length).toBeGreaterThan(0);
  });

  it('no longer guesses an unplugged drive from many missing files in one folder (FL-520)', async () => {
    const folder = '/photos/library/taylor/2024/';
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(12));
    paths(
      IntegrityReport.MissingFile,
      Array.from({ length: 3 }, (_, index) => `${folder}IMG_${index}.JPG`),
    );
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: '12 files need attention' })).toBeInTheDocument();
    expect(screen.queryByText('Check the drive before anything else')).not.toBeInTheDocument();
  });

  it('offers a restore from a backup for missing files, and says how many are RAW files to match (FL-520)', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(2));
    sdkMock.getIntegrityOverview.mockResolvedValue(overview({ missing: 2, rawToMatch: 1 }));
    paths(IntegrityReport.MissingFile, ['/a/IMG_1.CR2', '/a/IMG_2.JPG']);
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await screen.findByText(/1 of them is a RAW file/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Restore from a backup' }));
    expect(goto).toHaveBeenCalledWith(expect.stringContaining('area=backups&section=restore&files=missing'));
  });

  it('names a photo by the file name it came with, never the name it is stored under (FL-737)', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(1, 0, 1));
    sdkMock.getIntegrityReport.mockImplementation(({ $type }) =>
      Promise.resolve({
        items:
          $type === IntegrityReport.MissingFile
            ? [
                {
                  id: 'm',
                  type: $type,
                  path: '/data/upload/u/0b/fb/0bfb7144.jpg',
                  assetId: null,
                  originalFileName: 'beach-1.jpg',
                  fileKind: IntegrityReportFileKind.Photo,
                  ownerId: null,
                  ownerName: null,
                  viewable: true,
                },
              ]
            : $type === IntegrityReport.UntrackedFile
              ? [
                  {
                    id: 's',
                    type: $type,
                    path: '/data/upload/u/ab/cd/extra.jpg',
                    assetId: null,
                    originalFileName: null,
                    fileKind: IntegrityReportFileKind.Photo,
                    ownerId: null,
                    ownerName: null,
                    viewable: true,
                  },
                ]
              : [],
      }),
    );
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await screen.findByText('beach-1.jpg')).toBeInTheDocument();
    expect(screen.queryByText('0bfb7144.jpg')).not.toBeInTheDocument();
    expect(screen.queryByText('/data/upload/u/0b/fb/')).not.toBeInTheDocument();
    // FL-1533: a file that is in no library is no longer listed here by its path
    expect(screen.queryByText('extra.jpg')).not.toBeInTheDocument();
  });

  it('opens Missing files and Damaged files scanning just the photos these checks found (FL-737)', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(1, 1));
    sdkMock.getSummary.mockResolvedValue({ recoveryAvailable: true } as never);
    sdkMock.getIntegrityFindingAssets.mockImplementation(({ kind }) =>
      Promise.resolve({ assetIds: [kind === IntegrityFindingKind.Missing ? 'a-missing' : 'a-damaged'] }),
    );
    sdkMock.startMissingAssetScan.mockResolvedValue({ runId: 'r', operationId: 'o' });
    sdkMock.startCorruptAssetScan.mockResolvedValue({ runId: 'r', operationId: 'o' });
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('button', { name: 'Find it again' }));
    await vi.waitFor(() => expect(goto).toHaveBeenCalledWith(expect.stringContaining('section=missing-media')));
    expect(sdkMock.startMissingAssetScan).toHaveBeenCalledWith({ mediaHealthScanDto: { assetIds: ['a-missing'] } });

    await fireEvent.click(screen.getByRole('button', { name: 'Look for a good copy' }));
    await vi.waitFor(() => expect(goto).toHaveBeenCalledWith(expect.stringContaining('section=corrupt-media')));
    expect(sdkMock.startCorruptAssetScan).toHaveBeenCalledWith({ mediaHealthScanDto: { assetIds: ['a-damaged'] } });
  });

  it('still opens the tool when its scan cannot start (FL-737)', async () => {
    sdkMock.getIntegrityReportSummary.mockResolvedValue(counts(1));
    sdkMock.getIntegrityFindingAssets.mockResolvedValue({ assetIds: ['a'] });
    sdkMock.startMissingAssetScan.mockRejectedValue(new Error('409'));
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('button', { name: 'Find it again' }));
    await vi.waitFor(() => expect(goto).toHaveBeenCalledWith(expect.stringContaining('section=missing-media')));
  });

  it('shows a running check’s progress and stops it, keeping what was found (FL-520)', async () => {
    sdkMock.getQueue.mockResolvedValue({
      hasUnfinishedWork: true,
      statistics: { active: 1, waiting: 0, delayed: 0, paused: 0, completed: 0, failed: 0 },
    } as never);
    const running = overview({
      running: [{ type: IntegrityReport.ChecksumMismatch, startedAt: ran, done: 37, total: 100 }],
      history: [
        {
          type: IntegrityReport.MissingFile,
          startedAt: ran,
          finishedAt: '2026-10-14T09:44:00.000Z',
          outcome: IntegrityCheckOutcome.Completed,
          found: 0,
          checked: null,
        },
      ],
    });
    sdkMock.getIntegrityOverview.mockResolvedValue(running);
    sdkMock.stopIntegrityChecks.mockResolvedValue(overview());
    newStore();
    render(FileChecks, { pollMs: 10 });

    expect(await hero().findByRole('heading', { name: 'Checking your files now' })).toBeInTheDocument();
    expect(await hero().findByText('Reading files now · 37%')).toBeInTheDocument();
    expect(hero().getByText('Finished')).toBeInTheDocument();

    await fireEvent.click(hero().getByRole('button', { name: 'Stop' }));
    expect(sdkMock.stopIntegrityChecks).toHaveBeenCalled();
    expect(sdkMock.clearIntegrityReports).not.toHaveBeenCalled();
  });

  it('lists recent checks with what each found (FL-520)', async () => {
    sdkMock.getIntegrityOverview.mockResolvedValue(
      overview({
        history: [
          {
            type: IntegrityReport.ChecksumMismatch,
            startedAt: '2026-10-14T09:00:00.000Z',
            finishedAt: '2026-10-14T09:18:00.000Z',
            outcome: IntegrityCheckOutcome.Paused,
            found: 1,
            checked: 4210,
          },
          {
            type: IntegrityReport.MissingFile,
            startedAt: '2026-10-14T08:50:00.000Z',
            finishedAt: '2026-10-14T08:54:00.000Z',
            outcome: IntegrityCheckOutcome.Stopped,
            found: 0,
            checked: null,
          },
          {
            type: IntegrityReport.MissingFile,
            startedAt: '2026-10-14T08:40:00.000Z',
            finishedAt: '2026-10-14T08:40:02.000Z',
            outcome: IntegrityCheckOutcome.Completed,
            found: 0,
            checked: 1200,
          },
        ],
      }),
    );
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    expect(await screen.findByText(/4,210 files read · took 18 minutes · carries on next night/)).toBeInTheDocument();
    expect(screen.getByText('1 found')).toBeInTheDocument();
    expect(screen.getByText('Stopped before it finished')).toBeInTheDocument();
    // a two-second check reads in seconds, not "took 1 minute"
    expect(screen.getByText('1,200 files read · took 2 seconds')).toBeInTheDocument();
  });

  it('shows what became of the files that were in no library, as pictures, and opens their page (FL-1533)', async () => {
    sdkMock.getFoundFilesSummary.mockResolvedValue({
      back: 2,
      added: 9,
      spare: 3,
      spareSizeInBytes: 14_000_000,
      needs: 1,
      left: 0,
      leftovers: 0,
      leftoverSizeInBytes: 0,
      tidied: { previews: 0, previewSizeInBytes: 0, sidecars: 0 },
      groups: [],
    });
    sdkMock.getFoundFiles.mockResolvedValue({
      items: [
        {
          id: 'f1',
          fileName: 'IMG_7731.JPG',
          path: '/data/upload/u/3f/9a/IMG_7731.JPG',
          sizeInBytes: 1,
          outcome: FoundFileOutcome.Added,
          reason: null,
          ownerId: 'u',
          assetId: 'asset-1',
          viewable: true,
          sortedAt: ran,
        },
        // another account's photo is never asked for
        {
          id: 'f2',
          fileName: 'IMG_9002.jpg',
          path: '/data/upload/v/91/be/IMG_9002.jpg',
          sizeInBytes: 1,
          outcome: FoundFileOutcome.Added,
          reason: null,
          ownerId: 'v',
          assetId: 'asset-2',
          viewable: false,
          sortedAt: ran,
        },
      ],
      nextCursor: null,
    });
    const store = newStore();
    const { container } = render(FileChecks, { pollMs: 60_000 });

    expect(await screen.findByRole('heading', { name: '15 files weren’t in a library' })).toBeInTheDocument();
    expect(screen.getByText('11 are photos again')).toBeInTheDocument();
    expect(
      screen.getByText(/2 had gone missing and are back in their place\. 9 were new and joined the library\./),
    ).toBeInTheDocument();
    expect(screen.getByText('3 are spare copies')).toBeInTheDocument();
    expect(screen.getByText('1 needs a decision')).toBeInTheDocument();
    expect(container.querySelectorAll(':scope .found-strip img')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Delete these/ })).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'See the photos' }));
    expect(goto).toHaveBeenCalledWith(expect.stringContaining('section=found-files'));

    await fireEvent.click(screen.getByRole('switch', { name: 'Put found photos back by themselves' }));
    expect(store.draft.libraryCare?.putBackFoundFiles).toBe(false);
  });

  it('one switch per check writes every setting that check is made of', async () => {
    const store = newStore();
    render(FileChecks, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('switch', { name: 'Look for Missing files' }));
    expect(store.draft.integrityChecks.missingFiles.enabled).toBe(false);
    expect(store.draft.libraryCare?.healthScan).toBe(false);
    // Files not in a library still needs the reference audit.
    expect(store.draft.libraryCare?.integrityAudit).toBe(true);

    await fireEvent.click(screen.getByRole('switch', { name: 'Look for Files not in a library' }));
    expect(store.draft.integrityChecks.untrackedFiles.enabled).toBe(false);
    expect(store.draft.libraryCare?.integrityAudit).toBe(false);

    await fireEvent.click(screen.getByRole('switch', { name: 'Look for Damaged files' }));
    expect(store.draft.integrityChecks.checksumFiles.enabled).toBe(false);
    expect(store.draft.libraryCare?.checksumScan).toBe(false);
    expect(await hero().findByRole('heading', { name: 'File checks are off' })).toBeInTheDocument();
  });

  it('keeps the limits and start times as plain choices that write the saved values', async () => {
    const store = newStore();
    render(FileChecks, { pollMs: 60_000 });

    const stop = await screen.findByRole('combobox', { name: 'Stop after' });
    expect(stop).toHaveValue('60');
    await fireEvent.change(stop, { target: { value: '120' } });
    expect(store.draft.integrityChecks.checksumFiles.timeLimit).toBe(7_200_000);

    await fireEvent.click(screen.getByRole('button', { name: 'Half' }));
    expect(store.draft.integrityChecks.checksumFiles.percentageLimit).toBe(0.5);

    // FL-363: the overnight schedule decides when the checks run, so no start time is offered here
    expect(screen.queryByRole('combobox', { name: 'Damaged files check starts at' })).not.toBeInTheDocument();
    // no expression is ever shown
    expect(screen.queryByText(/\* \* \*/)).not.toBeInTheDocument();
  });

  it('checks one picked file at once and says what it found', async () => {
    sdkMock.searchAssets.mockResolvedValue({
      assets: { items: [{ id: 'a1', originalFileName: 'IMG_2291.HEIC', type: 'IMAGE' }] },
    } as never);
    sdkMock.checkIntegrityOne.mockResolvedValue({ result: IntegrityCheckOneResult.Mismatched });
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('button', { name: 'Check one file for Damaged files' }));
    const dialog = await screen.findByRole('dialog', { name: 'Damaged files: check one file' });
    await fireEvent.click(await within(dialog).findByRole('radio', { name: /IMG_2291.HEIC/ }));
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Check IMG_2291.HEIC' }));
    await vi.waitFor(() => expect(sdkMock.checkIntegrityOne).toHaveBeenCalledWith({ id: 'a1' }));
  });

  it('FileChecks turns automatic repair off', async () => {
    const store = newStore();
    render(FileChecks, { pollMs: 60_000 });

    const repair = await screen.findByRole('switch', { name: 'Repair damaged photos by themselves' });
    expect(repair).toBeChecked();
    expect(screen.getByText(/A repaired copy takes the damaged one’s place/)).toBeInTheDocument();

    // FL-1338: looking for missing files is a promise, as the mock says it
    expect(screen.getByRole('switch', { name: 'Look for missing files' })).toHaveTextContent('Always');

    await fireEvent.click(repair);

    expect(store.draft.libraryCare?.autoRepair).toBe(false);
    expect(
      screen.getByText('Damaged photos wait for you. You see each repair before choosing it.'),
    ).toBeInTheDocument();
  });

  it('opens Damaged and missing files from "When a check finds a problem" (FL-1338)', async () => {
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('button', { name: 'See damaged and missing files' }));
    expect(goto).toHaveBeenCalledWith('/user-settings?area=care&section=files');
  });

  it('offers Make them again for missing previews and playback copies (FL-2466)', async () => {
    sdkMock.getIntegrityOverview.mockResolvedValue({
      missing: 12,
      missingKinds: { originals: 2, sidecars: 0, remakeable: 10 },
      damaged: 0,
      unreadable: 0,
      stray: 0,
      rawToMatch: 0,
      unreachable: [],
      running: [],
      history: [],
    });
    sdkMock.remakeMissingDerivedFiles.mockResolvedValue({
      queued: 10,
      previews: 8,
      videos: 2,
      skipped: 0,
    });
    newStore();
    render(FileChecks, { pollMs: 60_000 });

    const btn = await screen.findByRole('button', { name: 'Make them again' });
    await fireEvent.click(btn);

    await vi.waitFor(() => expect(sdkMock.remakeMissingDerivedFiles).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Making them now')).toBeInTheDocument();
  });
});
