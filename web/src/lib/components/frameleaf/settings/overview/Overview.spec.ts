import { LookDesign, LookView } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { addMessages, locale as messages } from 'svelte-i18n';
import { get } from 'svelte/store';
import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
import { analyticsReportFixture } from '$lib/frameleaf/analytics.fixture';
import { libraryMove } from '$lib/frameleaf/library-move.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { locale } from '$lib/stores/preferences.store';
import en from '../../../../../../../i18n/en.json';
import Overview from './Overview.svelte';
import { byUrgency, growthPerDay, overviewLevel, roomLeft, sentence, statusPhrases } from './overview';

const sdk = vi.hoisted(() => ({
  getAttention: vi.fn(),
  setAttentionDismissed: vi.fn(),
  getAnalyticsReport: vi.fn(),
  getStorage: vi.fn(),
  getAboutInfo: vi.fn(),
  getBackupRestoreVerification: vi.fn(),
  getRenderWorkerCompatibility: vi.fn(),
  listMlDestinations: vi.fn(),
  getMlWorkloadRoutes: vi.fn(),
  getOvernight: vi.fn(),
  listAllBackupDevices: vi.fn(),
  getCloudBackupStatus: vi.fn(),
  getIntegrityOverview: vi.fn(),
  getUpgradeCheck: vi.fn(),
  getVersionCheck: vi.fn(),
  getLibraryMoveNotice: vi.fn(),
  resumeLibraryMovePause: vi.fn(),
  createJob: vi.fn(),
  listICloudConnections: vi.fn(),
  getAllLibraries: vi.fn(),
  getBuddyBackupStatus: vi.fn(),
  listDatabaseBackups: vi.fn(),
  getBackupSchedule: vi.fn(),
  getQueueJobs: vi.fn(),
}));
const cloud = vi.hoisted(() => ({
  listen: () => () => {},
  status: null as unknown,
  license: null,
  checkIn: vi.fn(),
  refresh: vi.fn(),
}));
const config = vi.hoisted(() => ({ draft: undefined as unknown }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', () => ({ getSystemConfigDraft: () => config.draft }));
vi.mock('$lib/managers/cloud-manager.svelte', () => ({ cloudManager: cloud }));
vi.mock('@frameleaf/sdk', async (original) => ({ ...(await original<typeof import('@frameleaf/sdk')>()), ...sdk }));
vi.mock('$lib/components/frameleaf/analytics/AnalyticsChart.svelte', async () => ({
  default: (await import('../../../../../test-data/components/MockText.svelte')).default,
}));

const healthy = {
  checkedAt: '2026-10-20T16:00:00.000Z',
  items: [],
  checks: [
    { kind: 'backup', state: 'ok' },
    { kind: 'storage', state: 'ok' },
    { kind: 'work', state: 'ok' },
    { kind: 'version', state: 'ok' },
  ],
  dismissed: [] as string[],
  fileProblems: { fixed: 0, needsYou: 0, since: null, latest: null },
  processingFailures: { count: 0, setAside: 0 },
  unexplainedOriginals: { count: 0, since: null },
  upgradeCheck: { state: 'none', checking: false, reason: null, checkedAt: null, fromVersion: null, toVersion: null },
};

describe('Overview (FL-363)', () => {
  // The status sentence is joined with Intl.ListFormat in the saved locale, so pin it to English.
  const originalLocale = get(locale);
  beforeAll(() => addMessages('dev', en));
  afterEach(() => locale.set(originalLocale));
  beforeEach(() => {
    locale.set('en');
    sdk.getAttention.mockReset().mockResolvedValue(healthy);
    sdk.getIntegrityOverview.mockReset().mockResolvedValue({ missing: 0, damaged: 0, unreadable: 0 });
    sdk.setAttentionDismissed.mockReset();
    sdk.getAnalyticsReport.mockReset().mockResolvedValue(analyticsReportFixture());
    sdk.getStorage.mockResolvedValue({
      diskUseRaw: 60e9,
      diskSizeRaw: 100e9,
      diskAvailableRaw: 40e9,
      diskUsagePercentage: 60,
    });
    sdk.getAboutInfo.mockResolvedValue({ version: '3.2.0' });
    sdk.getVersionCheck
      .mockReset()
      .mockResolvedValue({ checkedAt: '2026-10-01T00:00:00.000Z', releaseVersion: 'v3.2.0' });
    sdk.getBackupRestoreVerification.mockResolvedValue({ metadataVerifiedAt: '2026-10-01T00:00:00.000Z' });
    sdk.getRenderWorkerCompatibility.mockResolvedValue({
      qualified: ['studio_export', 'restoration'],
      unavailable: [],
    });
    sdk.listMlDestinations.mockResolvedValue([]);
    sdk.getMlWorkloadRoutes.mockResolvedValue({ routes: [] });
    sdk.getOvernight.mockResolvedValue({ timezone: 'UTC', nextRunAt: null, steps: [], run: null, nights: [] });
    sdk.listAllBackupDevices.mockReset().mockResolvedValue({ devices: [], nextOffset: null });
    sdk.getCloudBackupStatus.mockReset().mockResolvedValue({ drillNeedsAttention: false, lastDrill: null });
  });

  describe('claims the page can stand behind (FL-2125)', () => {
    it('says "Up to date" only once this server has looked for updates', async () => {
      const checked = render(Overview);
      expect(await screen.findByText('Up to date')).toBeInTheDocument();
      expect(screen.getByText(/Frameleaf is up to date/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Check now for updates' })).toBeNull();
      checked.unmount();

      sdk.getVersionCheck.mockResolvedValue({ checkedAt: null, releaseVersion: null });
      render(Overview);
      expect(await screen.findByText('Not checked for updates yet')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Check now for updates' })).toHaveAttribute(
        'href',
        expect.stringContaining('section=version-check'),
      );
      expect(screen.queryByText(/up to date/i)).toBeNull();
    });

    it('claims nothing about updates when the last check could not be read', async () => {
      sdk.getVersionCheck.mockRejectedValue(new Error('offline'));
      render(Overview);
      expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
      expect(screen.queryByText(/up to date/i)).toBeNull();
    });

    it('gives a forecast while there is room, and none once the drive is nearly full', async () => {
      const report = analyticsReportFixture();
      const measured = report.series.at(-1)!;
      sdk.getAnalyticsReport.mockResolvedValue({
        ...report,
        series: [
          { ...measured, through: '2026-01-01', physicalBytes: 1e12 },
          { ...measured, through: '2026-09-19', physicalBytes: 1.01e12 },
        ],
      });
      const forecast = 'Room for many more years of photos at the pace you add them.';
      const disk = (usedPercent: number, totalBytes: number) => ({
        diskUseRaw: (totalBytes * usedPercent) / 100,
        diskSizeRaw: totalBytes,
        diskAvailableRaw: (totalBytes * (100 - usedPercent)) / 100,
        diskUsagePercentage: usedPercent,
      });
      sdk.getStorage.mockResolvedValue(disk(60, 100e12));
      const roomy = render(Overview);
      expect(await screen.findByText(forecast)).toBeInTheDocument();
      roomy.unmount();

      sdk.getStorage.mockResolvedValue(disk(97, 100e12));
      render(Overview);
      expect(await screen.findByText('This drive is nearly full: 3 TB is left')).toBeInTheDocument();
      await screen.findByText('8 KB');
      expect(screen.queryByText(forecast)).toBeNull();
      expect(screen.queryByText(/this drive has room/i)).toBeNull();
    });
  });

  describe('the notices (FL-2030, FL-2031, FL-2032)', () => {
    afterEach(() => {
      cloud.status = null;
      libraryMove.notice = undefined;
      libraryMove.resumed = false;
    });
    const linked = (patch = {}) => ({
      state: 'linked',
      configured: true,
      remoteAccessEnabled: true,
      relinkRequested: false,
      cloneSuspected: false,
      heartbeatFailures: 0,
      lastContactAt: new Date().toISOString(),
      linkedAt: '2026-03-03T00:00:00.000Z',
      ...patch,
    });

    it('says when Frameleaf Cloud stopped hearing from this server, only after three tries, and checks in', async () => {
      cloud.status = linked({ heartbeatFailures: 2 });
      const quiet = render(Overview);
      expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
      quiet.unmount();

      cloud.status = linked({ heartbeatFailures: 3 });
      cloud.checkIn.mockRejectedValue(new Error('no'));
      render(Overview);
      expect(await screen.findByText('Frameleaf Cloud can’t hear from this server')).toBeInTheDocument();
      expect(screen.getByText('Not getting through')).toBeInTheDocument();
      expect(screen.getByText(/^The last check-in was today at /)).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Check in now' }));
      expect(await screen.findByText('Frameleaf Cloud still can’t hear from this server')).toBeInTheDocument();
    });

    it('sends a server that has to be linked again to its account page', async () => {
      cloud.status = linked({ relinkRequested: true, heartbeatFailures: 9 });
      render(Overview);
      expect(await screen.findByText('This server needs linking to Frameleaf again')).toBeInTheDocument();
      // it does check in, so nothing says the cloud can't hear it
      expect(screen.queryByText(/can’t hear from this server/i)).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Link again' })).toHaveAttribute(
        'href',
        expect.stringContaining('section=cloud-account'),
      );
    });

    it('says a link Frameleaf Cloud ended has ended, never "Not linked", and offers to link again (FL-2349)', async () => {
      cloud.status = linked({ state: 'revoked', revoked: { at: '2026-12-01T00:00:00.000Z', reason: null } });
      render(Overview);
      expect(await screen.findByText('Link ended')).toBeInTheDocument();
      expect(screen.getByText('Frameleaf Cloud ended this link')).toBeInTheDocument();
      expect(screen.queryByText('Not linked')).not.toBeInTheDocument();
      expect(screen.queryByText('No plan')).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Link again' })).toHaveAttribute(
        'href',
        expect.stringContaining('section=cloud-account'),
      );
    });

    it('lets an unfinished library move go, after asking', async () => {
      libraryMove.notice = {
        paused: true,
        stalled: true,
        lastContactAt: '2026-12-12T14:40:00.000Z',
        leaseExpiresAt: '2026-12-12T16:40:00.000Z',
      };
      render(Overview);
      expect(await screen.findByText('The library move didn’t finish')).toBeInTheDocument();
      expect(screen.getByText('Move not finished')).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
      expect(await screen.findByRole('dialog', { name: 'Turn uploads and changes back on?' })).toBeInTheDocument();
      expect(sdk.resumeLibraryMovePause).not.toHaveBeenCalled();
    });

    it('follows a check that is still running when the page opens', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const upgradeCheck = { ...healthy.upgradeCheck, checking: true, toVersion: '1.3.12' };
        sdk.getAttention.mockResolvedValue({ ...healthy, upgradeCheck });
        sdk.getUpgradeCheck.mockResolvedValue({
          ...upgradeCheck,
          state: 'attention',
          checking: false,
          findings: [{ reason: 'drive-missing', name: 'Family archive', path: '/mnt/usb', before: 3648 }],
        });
        render(Overview);
        expect(await screen.findByText('Checking that everything is still here')).toBeInTheDocument();
        await vi.advanceTimersByTimeAsync(5000);
        expect(await screen.findByText('“Family archive” can’t be reached since the update')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('names a drive that is missing since the update, until that is dismissed for this version', async () => {
      const upgradeCheck = {
        state: 'attention',
        checking: false,
        reason: 'upgrade-check-failed',
        checkedAt: '2026-10-20T15:00:00.000Z',
        fromVersion: '1.3.11',
        toVersion: '1.3.12',
      };
      sdk.getAttention.mockResolvedValue({ ...healthy, upgradeCheck });
      sdk.getUpgradeCheck.mockResolvedValue({
        ...upgradeCheck,
        findings: [{ reason: 'drive-missing', name: 'Family archive', path: '/mnt/usb', before: 3648 }],
      });
      const view = render(Overview);
      expect(await screen.findByText('“Family archive” can’t be reached since the update')).toBeInTheDocument();
      expect(screen.getByText('A drive can’t be reached')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'See the report' })).toHaveAttribute(
        'href',
        expect.stringContaining('section=after-update'),
      );
      view.unmount();

      sdk.getAttention.mockResolvedValue({ ...healthy, upgradeCheck, dismissed: ['after-update:1-3-12'] });
      render(Overview);
      expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'See the report' })).not.toBeInTheDocument();
      // what was dismissed stays in "What was checked"
      expect(screen.getByText('A drive can’t be reached')).toBeInTheDocument();
    });
  });

  it('reads every phone and says when one stopped sending photos (FL-518)', async () => {
    const phone = (displayName: string, quietForDays: number | null) => ({
      id: displayName,
      displayName,
      quietForDays,
      ownerId: 'u',
      deviceKey: displayName,
      platform: 'ios',
      model: 'iPhone',
      appVersion: '1.0',
      pendingCount: 0,
      lastSuccessfulBackupAt: null,
      reportedAt: '2026-10-20T00:00:00.000Z',
    });
    sdk.listAllBackupDevices.mockResolvedValue({
      devices: [phone('Taylor’s iPhone', 0), phone('Emma’s phone', 9), phone('New phone', null)],
      nextOffset: null,
    });
    render(Overview);

    expect(await screen.findByText('Emma’s phone hasn’t sent photos for 9 days')).toBeInTheDocument();
    expect(screen.getByText('1 phone behind')).toBeInTheDocument();
    expect(screen.getByText('Emma’s phone, 9 days')).toBeInTheDocument();
    // The five checks are healthy, so the status sentence names the phone, not "all is well".
    expect(screen.getByText('A phone hasn’t sent photos lately.')).toBeInTheDocument();
    expect(screen.queryByText(/Your library is backed up/)).not.toBeInTheDocument();
  });

  it('says there are no phones yet (FL-518)', async () => {
    render(Overview);
    expect(await screen.findByText('No phones yet')).toBeInTheDocument();
    expect(screen.getByText('Install the app to send photos here')).toBeInTheDocument();
  });

  it('draws the status without waiting for the library report', async () => {
    let arrive!: (report: ReturnType<typeof analyticsReportFixture>) => void;
    sdk.getAnalyticsReport.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    render(Overview);
    expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
    expect(sdk.getAnalyticsReport).toHaveBeenCalledWith({ scope: 'all', range: 'year', summaryOnly: true });
    expect(screen.getByText('40 GB free')).toBeInTheDocument();
    expect(screen.queryByText('Count now')).not.toBeInTheDocument();
    expect(screen.queryByText(/so far\./)).not.toBeInTheDocument();
    arrive(analyticsReportFixture());
    expect(await screen.findByText(/so far\./)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('status', { busy: true })).not.toBeInTheDocument());
  });

  it('reads the restore drill first: a failed drill needs the person now (FL-900)', async () => {
    sdk.getCloudBackupStatus.mockResolvedValue({
      drillNeedsAttention: true,
      lastDrill: { id: '00000000-0000-7000-8000-000000000001', result: 'failed', failedStep: 'unlock' },
    });
    render(Overview);
    expect(await screen.findByText('Your backup didn’t restore')).toBeInTheDocument();
    expect(screen.getByText(/backup didn’t restore in its last drill/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See the report' })).toHaveAttribute(
      'href',
      expect.stringContaining('drill=00000000-0000-7000-8000-000000000001'),
    );
  });

  it('says everything is working when nothing needs the person', async () => {
    render(Overview);
    expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
    expect(screen.getByText(/Your library is backed up/)).toBeInTheDocument();
    expect(screen.queryByText('Library available')).not.toBeInTheDocument();
    expect(screen.getByText('What was checked')).toBeInTheDocument();
    expect(screen.getByText('40 GB free')).toBeInTheDocument();
  });

  it('does not remind about backups while neither Cloud Backup nor Buddy Backup is turned on', async () => {
    sdk.getAttention.mockResolvedValue({
      ...healthy,
      checks: healthy.checks.map((check) => (check.kind === 'backup' ? { ...check, state: 'off' } : check)),
    });
    render(Overview);
    expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
    expect(screen.queryByText('Your library is not backed up yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/not backed up yet/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Needs your attention' })).not.toBeInTheDocument();
    // The check row still says how things stand, without a warning.
    expect(screen.getByText('Not backed up')).toBeInTheDocument();
  });

  it('says what is paused, and never calls paused work failed (FL-2108)', async () => {
    sdk.getAttention.mockResolvedValue({
      ...healthy,
      items: [
        {
          id: 'work:paused',
          kind: 'work',
          level: 'soon',
          reason: 'work-paused',
          since: null,
          work: { count: 122, queues: [{ name: 'smartSearch', count: 122 }], allPaused: false },
        },
      ],
    });
    render(Overview);

    expect(await screen.findByText('Paused · 122 left')).toBeInTheDocument();
    expect(screen.getByText('Visual search is paused')).toBeInTheDocument();
    expect(screen.getByText('Visual search is paused.')).toBeInTheDocument();
    expect(screen.queryByText(/122 failed|122 things failed|nothing has failed/i)).not.toBeInTheDocument();
  });

  it('says something needs the person now, most urgent first', async () => {
    sdk.getAttention.mockResolvedValue({
      ...healthy,
      items: [
        {
          id: 'version',
          kind: 'version',
          reason: 'new-version',
          level: 'soon',
          since: null,
          storage: null,
          backup: null,
          work: null,
          version: { current: '3.2.0', available: '3.3.0' },
        },
        {
          id: 'storage',
          kind: 'storage',
          reason: 'out-of-space',
          level: 'now',
          since: null,
          storage: { drive: 'library', availableBytes: 8e9, totalBytes: 500e9, usedPercent: 98 },
          backup: null,
          work: null,
          version: null,
        },
      ],
      checks: healthy.checks.map((check) =>
        check.kind === 'storage' || check.kind === 'version' ? { ...check, state: 'attention' } : check,
      ),
    });
    // AI unreachable too, so a per-row "Check again" on any of the three needs would show here.
    sdk.listMlDestinations.mockResolvedValue([{ id: 'lan', kind: 'lan', health: { status: 'unhealthy' } }]);
    sdk.getMlWorkloadRoutes.mockResolvedValue({ routes: [{ workload: 'clip', destinationId: 'lan' }] });
    render(Overview);
    expect(await screen.findByRole('heading', { name: 'Something needs you now' })).toBeInTheDocument();
    expect(await screen.findByText('Search and recognition are not answering')).toBeInTheDocument();
    expect(screen.getAllByText(/almost out of space/i).length).toBeGreaterThan(0);
    const list = screen.getByRole('list', { name: 'Needs your attention' });
    expect(list.querySelector('li')).toHaveClass('is-now');
    // UI review 2026-10-30 #17: the status names only the problems, and "Check again" is there once.
    expect(
      screen.getByText(
        'This drive is almost out of space, Search and recognition are not answering, and an update is ready.',
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Check again/ })).toHaveLength(1);
  });

  it('lists Studio as optional, never raising the headline, and lets it be dismissed on the server', async () => {
    sdk.getRenderWorkerCompatibility.mockResolvedValue({ qualified: ['restoration'], unavailable: ['studio_export'] });
    sdk.setAttentionDismissed.mockResolvedValue({ ...healthy, dismissed: ['studio'] });
    render(Overview);
    expect(await screen.findByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
    expect(screen.getByText('Optional')).toBeInTheDocument();
    // FL-2511: an export needs a connected computer, not a graphics card, and never runs on Cloud.
    expect(screen.getByText('Studio exports can’t run yet')).toBeInTheDocument();
    expect(screen.queryByText(/graphics card/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Use Frameleaf Cloud' })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(sdk.setAttentionDismissed).toHaveBeenCalledWith({ attentionDismissDto: { id: 'studio', dismissed: true } });
    await waitFor(() => expect(screen.queryByText('Optional')).not.toBeInTheDocument());
    expect(screen.getByText('Needs a computer')).toBeInTheDocument();
  });

  describe('damaged and missing files (FL-1338)', () => {
    const night = {
      startedAt: '2026-10-20T06:00:00.000Z',
      finishedAt: '2026-10-20T07:10:00.000Z',
      manual: false,
      results: {},
    };
    const withFiles = (
      fileProblems: { fixed: number; needsYou: number; since: string | null; latest: string | null },
      dismissed: string[] = [],
    ) => sdk.getAttention.mockResolvedValue({ ...healthy, fileProblems, dismissed });
    const lastNight = {
      fixed: 287,
      needsYou: 0,
      since: '2026-10-20T06:30:00.000Z',
      latest: '2026-10-20T07:05:00.000Z',
    };

    beforeEach(() => {
      sdk.getAttention.mockResolvedValue(healthy);
      sdk.getOvernight.mockResolvedValue({ timezone: 'UTC', nextRunAt: null, steps: [], run: null, nights: [night] });
    });

    it('says what Frameleaf fixed last night without making the status a warning', async () => {
      withFiles(lastNight);
      render(Overview);

      expect(await screen.findByText('Frameleaf fixed 287 photos last night')).toBeInTheDocument();
      expect(screen.getByText('Done for you')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Review what changed' })).toHaveAttribute(
        'href',
        '/user-settings?area=care&section=files&tab=fixed',
      );
      expect(screen.getByRole('heading', { name: 'Everything is working' })).toBeInTheDocument();
      expect(screen.getByText(/Your library is backed up/)).toBeInTheDocument();
      expect(screen.getByText('All there')).toBeInTheDocument();
      expect(screen.getByText('287 fixed last night')).toBeInTheDocument();
    });

    it('says today, or this week, when the fixes were not in the last night', async () => {
      withFiles({ fixed: 3, needsYou: 0, since: '2026-10-20T14:00:00.000Z', latest: '2026-10-20T15:00:00.000Z' });
      const view = render(Overview);
      expect(await screen.findByText('Frameleaf fixed 3 photos today')).toBeInTheDocument();
      view.unmount();

      withFiles({ fixed: 1, needsYou: 0, since: '2026-10-15T14:00:00.000Z', latest: '2026-10-15T14:00:00.000Z' });
      render(Overview);
      expect(await screen.findByText('Frameleaf fixed 1 photo this week')).toBeInTheDocument();
    });

    it("lists the files Frameleaf couldn't process in what needs you, from a field of its own (FL-862)", async () => {
      sdk.getAttention.mockResolvedValue({ ...healthy, processingFailures: { count: 3, setAside: 1 } });
      render(Overview);

      // in the list, and said in the sentence under the title too
      expect(await screen.findAllByText(/3 files couldn’t be processed/)).toHaveLength(2);
      expect(screen.getByRole('link', { name: 'See the files' })).toHaveAttribute(
        'href',
        '/user-settings?area=care&section=couldnt-process',
      );
    });

    it('shows no row when nothing was fixed', async () => {
      render(Overview);
      expect(await screen.findByText('All there')).toBeInTheDocument();
      expect(screen.queryByText('Done for you')).not.toBeInTheDocument();
      expect(screen.queryByText(/Frameleaf fixed/)).not.toBeInTheDocument();
    });

    it('dismisses the row on the server, and keeps it away after a reload', async () => {
      withFiles(lastNight);
      sdk.setAttentionDismissed.mockImplementation(async ({ attentionDismissDto: { id } }) => ({
        ...healthy,
        fileProblems: lastNight,
        dismissed: [id],
      }));
      const view = render(Overview);
      await screen.findByText('Frameleaf fixed 287 photos last night');
      const row = screen.getByText('Frameleaf fixed 287 photos last night').closest('li')!;
      await fireEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));

      expect(sdk.setAttentionDismissed).toHaveBeenCalledWith({
        attentionDismissDto: { id: `fileproblems:${Date.parse(lastNight.latest)}`, dismissed: true },
      });
      await waitFor(() => expect(screen.queryByText('Frameleaf fixed 287 photos last night')).not.toBeInTheDocument());
      view.unmount();

      withFiles(lastNight, [`fileproblems:${Date.parse(lastNight.latest)}`]);
      render(Overview);
      expect(await screen.findByText('All there')).toBeInTheDocument();
      expect(screen.queryByText('Frameleaf fixed 287 photos last night')).not.toBeInTheDocument();
    });

    it('takes back the older Done-for-you dismissals, so they never crowd out the others', async () => {
      const older = ['fileproblems:1760000000000', 'fileproblems:1760500000000'];
      withFiles(lastNight, ['studio', ...older]);
      const id = `fileproblems:${Date.parse(lastNight.latest)}`;
      let kept = ['studio', ...older];
      sdk.setAttentionDismissed.mockImplementation(async ({ attentionDismissDto }) => {
        kept = attentionDismissDto.dismissed
          ? [...kept, attentionDismissDto.id]
          : kept.filter((other) => other !== attentionDismissDto.id);
        return { ...healthy, fileProblems: lastNight, dismissed: kept };
      });
      render(Overview);
      const row = (await screen.findByText('Frameleaf fixed 287 photos last night')).closest('li')!;
      await fireEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));

      await waitFor(() => expect(sdk.setAttentionDismissed).toHaveBeenCalledTimes(3));
      expect(sdk.setAttentionDismissed.mock.calls.map(([{ attentionDismissDto }]) => attentionDismissDto)).toEqual([
        { id, dismissed: true },
        { id: older[0], dismissed: false },
        { id: older[1], dismissed: false },
      ]);
      expect(kept).toEqual(['studio', id]);
      expect(screen.queryByText('Frameleaf fixed 287 photos last night')).not.toBeInTheDocument();
    });

    it('takes back nothing when another need is dismissed', async () => {
      const older = 'fileproblems:1760000000000';
      sdk.getAttention.mockResolvedValue({ ...healthy, dismissed: [older] });
      sdk.getRenderWorkerCompatibility.mockResolvedValue({
        qualified: ['restoration'],
        unavailable: ['studio_export'],
      });
      sdk.setAttentionDismissed.mockResolvedValue({ ...healthy, dismissed: [older, 'studio'] });
      render(Overview);
      expect(await screen.findByText('Optional')).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

      await waitFor(() => expect(sdk.setAttentionDismissed).toHaveBeenCalledTimes(1));
      expect(sdk.setAttentionDismissed).toHaveBeenCalledWith({
        attentionDismissDto: { id: 'studio', dismissed: true },
      });
    });

    it('says last night only when the first and the newest fix were both in it', async () => {
      // the first fix was in last night's run, the newest after it: not "last night"
      withFiles({ ...lastNight, latest: '2026-10-20T14:00:00.000Z' });
      render(Overview);
      expect(await screen.findByText('Frameleaf fixed 287 photos today')).toBeInTheDocument();
    });

    it('stays dismissed as the week rolls, and shows again when a newer fix lands', async () => {
      const dismissedAt = `fileproblems:${Date.parse(lastNight.latest)}`;
      // the oldest fix aged out: since moved on, latest did not
      withFiles({ ...lastNight, fixed: 12, since: '2026-10-20T06:50:00.000Z' }, [dismissedAt]);
      const view = render(Overview);
      expect(await screen.findByText('All there')).toBeInTheDocument();
      expect(screen.queryByText(/Frameleaf fixed/)).not.toBeInTheDocument();
      view.unmount();

      withFiles({ ...lastNight, fixed: 290, latest: '2026-10-20T14:00:00.000Z' }, [dismissedAt]);
      render(Overview);
      expect(await screen.findByText('Frameleaf fixed 290 photos today')).toBeInTheDocument();
    });

    it('adds a need, and says it in the status, when files need the person', async () => {
      withFiles({ ...lastNight, needsYou: 13 });
      // FL-2105: the counts every file health page shows, each kind under its own name
      sdk.getIntegrityOverview.mockResolvedValue({ missing: 10, damaged: 3, unreadable: 1 });
      render(Overview);

      expect(await screen.findByText('13 photos need a look')).toBeInTheDocument();
      expect(screen.getByText('When you can')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'See what you can do' })).toHaveAttribute(
        'href',
        '/user-settings?area=care&section=files&tab=needs',
      );
      expect(screen.getByText('10 missing · 2 damaged · 1 won’t open')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Working, with 1 thing to look at' })).toBeInTheDocument();
      expect(screen.getByText('13 photos need a look.')).toBeInTheDocument();
      expect(screen.getByText('Frameleaf fixed 287 photos last night')).toBeInTheDocument();
    });
  });
});

/** FL-2492: 2.0's Everyday view draws the same page with its list of pages, and Advanced as the classic look does. */
describe('Overview in Frameleaf 2.0', () => {
  const night = {
    startedAt: '2026-10-20T06:00:00.000Z',
    finishedAt: '2026-10-20T07:10:00.000Z',
    manual: false,
    results: { folders: 'failed' },
  };
  const drive = { diskUseRaw: 60e9, diskSizeRaw: 100e9, diskAvailableRaw: 40e9, diskUsagePercentage: 60 };
  let told: Record<string, { words: string }>[] = [];
  const pages = createRawSnippet<[Record<string, { tone: KitTone; words: string }>]>((status) => ({
    render: () => {
      told.push(status());
      return '<nav>the pages</nav>';
    },
  }));
  const settings = { baseline: { newVersionCheck: { enabled: true } } };

  beforeAll(() => addMessages('en', en));
  beforeEach(async () => {
    told = [];
    locale.set('en');
    await messages.set('en');
    config.draft = settings;
    for (const mock of Object.values(sdk)) {
      mock.mockReset().mockResolvedValue(null);
    }
    sdk.getAttention.mockResolvedValue(healthy);
    sdk.getStorage.mockResolvedValue(drive);
    sdk.getAboutInfo.mockResolvedValue({ version: '3.2.0' });
    sdk.getVersionCheck.mockResolvedValue({ checkedAt: '2026-10-01T00:00:00.000Z', releaseVersion: 'v3.2.0' });
    sdk.getIntegrityOverview.mockResolvedValue({ missing: 0, damaged: 0, unreadable: 0 });
    sdk.getRenderWorkerCompatibility.mockResolvedValue({
      qualified: ['studio_export', 'restoration'],
      unavailable: [],
    });
    sdk.listMlDestinations.mockResolvedValue([]);
    sdk.getMlWorkloadRoutes.mockResolvedValue({ routes: [] });
    sdk.getOvernight.mockResolvedValue({
      timezone: 'UTC',
      nextRunAt: night.startedAt,
      steps: [],
      run: null,
      nights: [night],
    });
    sdk.listAllBackupDevices.mockResolvedValue({ devices: [], nextOffset: null });
    sdk.getAnalyticsReport.mockResolvedValue(analyticsReportFixture());
  });
  afterEach(async () => {
    config.draft = undefined;
    history.replaceState(null, '', '/');
    await look.set({ design: LookDesign.Classic, view: LookView.Everyday });
    await messages.set('dev');
  });

  const group = () => document.querySelector<HTMLDetailsElement>('#what-was-checked details')!;
  const ready = () =>
    screen.findByRole('heading', { level: 2, name: /Everything is working|Something needs|Working, with/ });
  /** Everything the page says, whatever the capitals. */
  const says = () => {
    const words = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent!.trim().replaceAll(' & ', ' and ').toLowerCase();
      if (text && !walker.currentNode.parentElement!.closest('style, script')) {
        words.add(text);
      }
    }
    for (const node of document.querySelectorAll('[aria-label]')) {
      words.add(node.getAttribute('aria-label')!.replaceAll(' & ', ' and ').toLowerCase());
    }
    return words;
  };
  /** What a view of 2.0 leaves out on purpose, and why. */
  const REVIEWED_WORDS: Record<string, string> = {};
  // FL-2540: Advanced draws the checks as a picture. Each one is a link that carries its own name and answer.
  const PICTURED = new Set([
    'the line at the top is built from these. each one opens the page that looks after it.',
    'open',
    'storage',
    'the drive your library is on',
    'photos, videos and library data',
    'photos arriving from the frameleaf app',
    'every original is there and opens',
    'remote access and cloud backup storage',
    'search, faces and text in photos',
    'thumbnails, faces, videos and more',
    'the clean-up, new photos from folders and icloud, and file checks',
    'exports, restoration and quick edits',
    'drive space used',
    '60 gb used',
    'of 100 gb · 3 gb free',
    'of 100 gb · 40 gb free',
  ]);
  const pictured = (text: string) =>
    PICTURED.has(text) ||
    /^open (backup|storage|your files|search and recognition|background work|this server|frameleaf cloud|phones|overnight work|studio exports)$/.test(
      text,
    );

  const troubled = () => {
    sdk.getAttention.mockResolvedValue({
      ...healthy,
      items: [
        {
          id: 'version',
          kind: 'version',
          reason: 'new-version',
          level: 'soon',
          since: null,
          storage: null,
          backup: null,
          work: null,
          version: { current: '3.2.0', available: '3.3.0' },
        },
      ],
      fileProblems: { fixed: 4, needsYou: 13, since: night.startedAt, latest: night.finishedAt },
    });
    sdk.getRenderWorkerCompatibility.mockResolvedValue({ qualified: ['restoration'], unavailable: ['studio_export'] });
    sdk.getStorage.mockResolvedValue({ ...drive, diskUsagePercentage: 97, diskAvailableRaw: 3e9 });
    sdk.getAnalyticsReport.mockResolvedValue({ ...analyticsReportFixture(), series: [] });
  };
  it.each([
    ['all is well', () => {}],
    ['things are wrong', troubled],
    ['nothing looks for updates', () => (config.draft = { baseline: { newVersionCheck: { enabled: false } } })],
    [
      'little could be read',
      () => {
        for (const mock of [sdk.getVersionCheck, sdk.getAnalyticsReport, sdk.getOvernight, sdk.listAllBackupDevices]) {
          mock.mockRejectedValue(new Error('offline'));
        }
      },
    ],
  ])('says everything the classic page says, in both views, when %s', async (_, prepare) => {
    prepare();
    const draw = async (choice: { design: LookDesign; view?: LookView }) => {
      await look.set(choice);
      const drawn = render(Overview, choice.view === LookView.Everyday ? { pages } : {});
      await ready();
      if (choice.view === LookView.Everyday) {
        group().open = true;
        group().dispatchEvent(new Event('toggle'));
      }
      await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull());
      const words = says();
      drawn.unmount();
      return words;
    };
    const classic = await draw({ design: LookDesign.Classic });
    expect(classic.size).toBeGreaterThan(40);
    for (const view of [LookView.Everyday, LookView.Advanced]) {
      const words = await draw({ design: LookDesign.V2, view });
      expect(
        [...classic].filter(
          (text) =>
            !words.has(text) && REVIEWED_WORDS[text] === undefined && !(view === LookView.Advanced && pictured(text)),
        ),
        view,
      ).toEqual([]);
    }
  });

  it('keeps what was checked closed in Everyday, and counts the library only once it is opened', async () => {
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    render(Overview, { pages });
    await ready();
    expect(group().open).toBe(false);
    expect(sdk.getAnalyticsReport).not.toHaveBeenCalled();
    group().open = true;
    group().dispatchEvent(new Event('toggle'));
    await waitFor(() => expect(sdk.getAnalyticsReport).toHaveBeenCalledTimes(1));
  });

  it('counts the library at once in Advanced', async () => {
    await look.set({ design: LookDesign.V2, view: LookView.Advanced });
    render(Overview);
    await waitFor(() => expect(sdk.getAnalyticsReport).toHaveBeenCalledTimes(1));
  });

  it('draws every check in Advanced as a link to its own page, and reads the picture’s answers once', async () => {
    sdk.listICloudConnections.mockRejectedValue(new Error('offline'));
    sdk.getAllLibraries.mockResolvedValue([]);
    await look.set({ design: LookDesign.V2, view: LookView.Advanced });
    render(Overview);
    await ready();
    const picture = document.querySelector('#what-was-checked')! as HTMLElement;
    for (const name of [
      /^Phones/,
      /^Your Files/,
      /^This Server.*Frameleaf 3\.2\.0/,
      /^Manage storage/,
      /^Backup/,
      /^Frameleaf Cloud/,
      /^Search and Recognition/,
      /^Background Work/,
      /^Overnight Work.*1 step didn’t finish/,
      /^Studio Exports/,
    ]) {
      expect(within(picture).getByRole('link', { name })).toHaveAttribute('href');
    }
    expect(await within(picture).findByRole('link', { name: /Your iCloud Photos Couldn’t check/ })).toBeInTheDocument();
    expect(within(picture).getByRole('link', { name: /Added Folders No folders yet/ })).toBeInTheDocument();
    expect(sdk.getAllLibraries).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(sdk.getAllLibraries).toHaveBeenCalledTimes(2));
  });

  it('says a night that did not finish beside the closed group', async () => {
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    render(Overview, { pages });
    await ready();
    expect(group().open).toBe(false);
    expect(group().querySelector('summary')).toHaveTextContent('Overnight Work · 1 step didn’t finish');
  });

  it('says nothing about any page until the answers are in', async () => {
    sdk.getAttention.mockReturnValue(new Promise(() => {}));
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    render(Overview, { pages });
    expect(told).toEqual([{}]);
  });

  it('opens the group for an address that asks for it', async () => {
    history.replaceState(null, '', '/user-settings?area=overview#what-was-checked');
    await look.set({ design: LookDesign.V2, view: LookView.Everyday });
    render(Overview, { pages });
    await waitFor(() => expect(group()?.open).toBe(true));
    expect(document.activeElement).toBe(group().querySelector('summary'));
    expect(sdk.getAnalyticsReport).toHaveBeenCalled();
  });

  it.each([LookView.Everyday, LookView.Advanced])('leads to what was checked after a dismissal in %s', async (view) => {
    sdk.getRenderWorkerCompatibility.mockResolvedValue({ qualified: ['restoration'], unavailable: ['studio_export'] });
    sdk.setAttentionDismissed.mockResolvedValue({ ...healthy, dismissed: ['studio'] });
    await look.set({ design: LookDesign.V2, view });
    render(Overview, view === LookView.Everyday ? { pages } : {});
    await ready();
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(document.activeElement?.closest('#what-was-checked')).not.toBeNull());
    expect(screen.getByText('Needs a computer')).toBeInTheDocument();
    if (view === LookView.Everyday) {
      expect(group().open).toBe(true);
    }
  });
});

describe('overview rules', () => {
  it('says only what is wrong while something is (UI review 2026-10-30 #17)', () => {
    const fine = { wrong: false, text: 'Frameleaf is up to date' };
    const full = { wrong: true, text: 'this drive is almost full' };
    expect(statusPhrases([fine, full])).toEqual(['this drive is almost full']);
    expect(statusPhrases([fine])).toEqual(['Frameleaf is up to date']);
    expect(statusPhrases([])).toEqual([]);
  });

  it('answers with three levels', () => {
    expect(overviewLevel([])).toBe('ok');
    expect(overviewLevel(['look'])).toBe('attention');
    expect(overviewLevel(['look', 'now'])).toBe('urgent');
    // An optional feature that is not set up (Studio without a graphics card) never raises the headline.
    expect(overviewLevel(['optional'])).toBe('ok');
    expect(overviewLevel(['optional', 'look'])).toBe('attention');
    expect(
      byUrgency([
        { level: 'optional' as const, id: 0 },
        { level: 'look' as const, id: 1 },
        { level: 'now' as const, id: 2 },
      ]).map((n) => n.id),
    ).toEqual([2, 1, 0]);
  });

  it('works out the room left at the pace photos are added', () => {
    const series = [
      { through: '2026-01-31T00:00:00.000Z', physicalBytes: 100e9 },
      { through: '2026-07-31T00:00:00.000Z', physicalBytes: 281e9 },
    ];
    const perDay = growthPerDay(series)!;
    expect(perDay).toBeCloseTo(1e9, -7);
    expect(roomLeft(120e9, perDay)).toEqual({ unit: 'months', count: 4 });
    expect(roomLeft(10e9, perDay)).toEqual({ unit: 'days', count: 10 });
    expect(roomLeft(10e9, null)).toBeNull();
    // FL-1870: past fifty years the estimate is "many more years", never "20739 more years".
    expect(roomLeft(perDay * 365 * 49, perDay)).toEqual({ unit: 'years', count: 49 });
    expect(roomLeft(perDay * 365 * 20_739, perDay)).toEqual({ unit: 'many', count: 50 });
    expect(growthPerDay(series.slice(0, 1))).toBeNull();
  });

  it('builds a sentence from phrases', () => {
    expect(sentence('your library is backed up')).toBe('Your library is backed up.');
  });
});
