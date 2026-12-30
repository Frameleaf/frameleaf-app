import { AnalyticsCameraKind, AnalyticsScopeKind, AnalyticsSeenLabel, AnalyticsState } from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import LibraryAnalytics from '$lib/components/frameleaf/analytics/LibraryAnalytics.svelte';
import { analyticsInsightsFixture, analyticsReportFixture } from '$lib/frameleaf/analytics.fixture';
import { look } from '$lib/frameleaf/look.svelte';
import en from '../../../../../../i18n/en.json';

/**
 * FL-79: the Library analytics page. The pure table/CSV reconciliation is in `analytics.spec.ts`;
 * this checks what the page renders from a report — real stale/unknown states, processing left out
 * for an account, data tables holding the plotted values, and a CSV export that never touches the
 * network.
 */

const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/system-settings?area=analytics') } }));
const auth = vi.hoisted(() => ({ user: { id: 'me', isAdmin: true } }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: auth }));
const downloadBlob = vi.hoisted(() => vi.fn());
vi.mock('$lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/utils')>()),
  downloadBlob,
}));

const scopes = [
  { value: 'all', kind: AnalyticsScopeKind.Host, label: '', userId: null, libraryId: null, removed: false },
  {
    value: 'account:11111111-1111-4111-8111-111111111111',
    kind: AnalyticsScopeKind.Account,
    label: 'Taylor',
    userId: '11111111-1111-4111-8111-111111111111',
    libraryId: null,
    removed: false,
  },
];

describe('LibraryAnalytics', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    goto.mockReset();
    downloadBlob.mockReset();
    auth.user = { id: 'me', isAdmin: true };
  });

  it('shows measured values, the whole volume beside the selection, and no sample-data badge', () => {
    render(LibraryAnalytics, { report: analyticsReportFixture() });
    expect(screen.getByRole('heading', { level: 1, name: 'Library analytics' })).toBeInTheDocument();
    expect(screen.queryByText(/sample data/i)).not.toBeInTheDocument();
    expect(screen.getAllByText('Storage used').length).toBeGreaterThan(0);
    expect(screen.queryByText(/other libraries|host files/i)).not.toBeInTheDocument();
    expect(
      screen.getByText('Periods without a nightly reading are shown as gaps.', { exact: false }),
    ).toBeInTheDocument();
  });

  it('ends on the day it was read, not the UTC day, which can already be tomorrow (FL-2128)', () => {
    render(LibraryAnalytics, {
      report: analyticsReportFixture({ through: '2026-09-20', generatedAt: '2026-09-19T12:00:00.000Z' }),
    });
    expect(screen.getByText(/show the library as read on Sep 19, 2026\./)).toBeInTheDocument();
    expect(screen.queryByText(/Sep 20, 2026/)).not.toBeInTheDocument();
  });

  it('shows unknown history instead of a chart, and an unreadable volume as unknown', () => {
    const base = analyticsReportFixture();
    render(LibraryAnalytics, {
      report: analyticsReportFixture({
        history: { ...base.history, state: AnalyticsState.Unknown, lastObservedAt: null },
        host: {
          state: AnalyticsState.Unknown,
          observedAt: null,
          volumeUsedBytes: null,
          capacityBytes: null,
          freeBytes: null,
        },
      }),
    });
    expect(screen.getByText('No history yet')).toBeInTheDocument();
    expect(screen.getAllByText(/Growth charts start tomorrow, after tonight’s count/).length).toBeGreaterThan(0);
    // FL-363: the count that starts the charts is a button on the banner
    expect(screen.getByRole('button', { name: 'Count now' })).toBeInTheDocument();
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    expect(screen.getAllByText(/could not be read/).length).toBeGreaterThan(0);
  });

  it('marks stale history with when it was last collected', () => {
    const base = analyticsReportFixture();
    render(LibraryAnalytics, {
      report: analyticsReportFixture({ history: { ...base.history, state: AnalyticsState.Stale } }),
    });
    expect(screen.getByText('Out of date')).toBeInTheDocument();
    expect(screen.getByText(/was last collected/)).toBeInTheDocument();
  });

  it('FL-1455: hatches and labels rebuilt growth, explains it, and names the source in the table', () => {
    const bucket = analyticsReportFixture().series[1];
    const { container } = render(LibraryAnalytics, {
      report: analyticsReportFixture({
        series: [
          {
            ...bucket,
            key: 'a',
            through: '2026-07-31',
            items: 40,
            observedAt: '2026-07-31T23:59:59.999Z',
            rebuilt: true,
          },
          {
            ...bucket,
            key: 'b',
            through: '2026-08-31',
            items: 60,
            observedAt: '2026-08-31T23:59:59.999Z',
            rebuilt: true,
          },
          {
            ...bucket,
            key: 'c',
            through: '2026-09-15',
            items: 80,
            observedAt: '2026-09-15T00:05:00.000Z',
            rebuilt: false,
          },
          {
            ...bucket,
            key: 'd',
            through: '2026-09-19',
            items: 100,
            observedAt: '2026-09-19T00:05:00.000Z',
            rebuilt: false,
          },
        ],
      }),
    });
    const band = container.querySelector(':scope #an-growth .band');
    expect(band).toHaveAttribute('data-band-from', '0');
    expect(band).toHaveAttribute('data-band-to', '1');
    expect(band).toHaveTextContent('Rebuilt');
    const note = screen.getByTestId('growth-rebuilt-note');
    expect(note).toHaveTextContent('Rebuilt history.');
    expect(note).toHaveTextContent('Frameleaf started counting your library on Sep 15, 2026.');

    const growthTable = container.querySelector('[data-table-id="growth"]') as HTMLElement;
    expect(within(growthTable).getByRole('columnheader', { name: 'Source' })).toBeInTheDocument();
    expect(within(growthTable).getAllByText('Rebuilt from today’s items')).toHaveLength(2);
    expect(within(growthTable).getAllByText('Nightly reading')).toHaveLength(2);
  });

  it('draws no rebuilt band or note when every bucket is a reading', () => {
    const { container } = render(LibraryAnalytics, { report: analyticsReportFixture() });
    expect(container.querySelector(':scope #an-growth .band')).toBeNull();
    expect(screen.queryByTestId('growth-rebuilt-note')).not.toBeInTheDocument();
  });

  it('leaves processing out for an account instead of drawing zeros', () => {
    render(LibraryAnalytics, {
      report: analyticsReportFixture({
        scope: scopes[1].value,
        scopeKind: AnalyticsScopeKind.Account,
        scopeLabel: 'Taylor',
        processing: {
          available: false,
          attempts: 0,
          completed: 0,
          failed: 0,
          durationMs: 0,
          estimatedCostUsd: null,
          costedAttempts: 0,
          uncostedAttempts: 0,
        },
      }),
    });
    expect(screen.getByText(/Processing is recorded for the whole server/)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /Processing outcomes/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Estimated cost on Frameleaf Cloud/)).not.toBeInTheDocument();
  });

  it('shows an account its own storage, and the Storage card as the whole drive', () => {
    render(LibraryAnalytics, {
      report: analyticsReportFixture({
        scope: scopes[1].value,
        scopeKind: AnalyticsScopeKind.Account,
        scopeLabel: 'Taylor',
      }),
    });
    // 8 kB of originals on a 1 MB drive that is 60% used: the account's 1%, not the drive's 60%.
    expect(screen.getByRole('img', { name: '1% of the volume used' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: '60% of the volume used' })).not.toBeInTheDocument();
    expect(screen.getByText(/^Whole drive: /)).toBeInTheDocument();
  });

  it('answers each lower card in its title under a kicker, and links its sections from a bar', async () => {
    const report = analyticsReportFixture();
    render(LibraryAnalytics, { report });
    const added = report.series.reduce((total, row) => total + row.photos + row.videos, 0);
    const each = Math.round(added / report.series.length).toLocaleString('en');
    expect(
      screen.getByRole('heading', { level: 2, name: new RegExp(`About ${each} new photos and videos a`) }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /^Dates for \d+%, places for \d+%$/ })).toBeInTheDocument();
    const bar = await screen.findByRole('navigation', { name: 'Sections of this page' });
    expect(await within(bar).findByRole('link', { name: 'Overview' })).toHaveAttribute('href', '#an-overview');
    expect(within(bar).getByRole('link', { name: 'Activity' })).toHaveAttribute('href', '#an-activity');
  });

  it('pluralises photo and video counts', () => {
    render(LibraryAnalytics, { report: analyticsReportFixture() });
    expect(screen.getByText('5 photos · 1 video')).toBeInTheDocument();
    expect(screen.queryByText(/1 videos/)).not.toBeInTheDocument();
  });

  it('labels the processing cost as an estimate, never a charge', () => {
    render(LibraryAnalytics, { report: analyticsReportFixture() });
    const row = screen
      .getByRole('rowheader', { name: 'Estimated cost on Frameleaf Cloud', hidden: true })
      .closest('tr')!;
    expect(within(row).getByText(/Not a bill\./)).toBeInTheDocument();
  });

  it('puts the plotted arrivals in the data table, totalling the upload calendar', () => {
    const report = analyticsReportFixture();
    const { container } = render(LibraryAnalytics, { report });
    const arrivals = container.querySelector(':scope [data-table-id="arrivals"] tbody')!;
    const cells = [...arrivals.querySelectorAll(':scope > tr')].map((row) =>
      [...row.querySelectorAll(':scope > td')].reduce((sum, cell) => sum + Number(cell.textContent), 0),
    );
    const uploaded = report.days.reduce((sum, day) => sum + day.uploaded, 0);
    expect(cells.reduce((sum, value) => sum + value, 0)).toBe(uploaded);
    // the chart draws one bar per non-empty value, with the value in its title
    const chart = screen.getByRole('img', { name: /Photo and video arrivals/ });
    const bars = [...chart.querySelectorAll(':scope rect title')].map((title) =>
      Number(/: ([\d,.]+)/.exec(title.textContent!)![1]),
    );
    expect(bars.reduce((sum, value) => sum + value, 0)).toBe(uploaded);
  });

  it('exports the CSV in the browser without any request', async () => {
    render(LibraryAnalytics, { report: analyticsReportFixture() });
    // FL-363: backup status is in Backup; this page only links there.
    expect(screen.queryByRole('region', { name: 'Backup & hosting' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Backup/ })).toBeInTheDocument();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    const [blob, name] = downloadBlob.mock.calls[0] as [Blob, string];
    expect(name).toBe('frameleaf-analytics-all-90days-items-2026-09-19.csv');
    expect(await blob.text()).toContain('"section","row","column"');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByText(/CSV download started/)).toBeInTheDocument();
    fetchSpy.mockRestore();
  });

  it('leaves the scope to the command center picker: no second scope select on the page', () => {
    render(LibraryAnalytics, { report: analyticsReportFixture() });
    expect(screen.queryByLabelText('Library scope')).toBeNull();
    expect(screen.getByLabelText('Date range')).toBeInTheDocument();
  });

  describe('the dashboard (FL-79, AnalyticsDashboard.jsx)', () => {
    /** The exact counts a panel's data table holds, summed. */
    const tableTotal = (container: HTMLElement, id: string) =>
      [...container.querySelectorAll(`:scope [data-table-id="${CSS.escape(id)}"] tbody > tr`)].reduce(
        (sum, row) => sum + Number(row.querySelector(':scope > td:last-child')!.textContent!.replaceAll(',', '')),
        0,
      );
    const panel = (container: HTMLElement, id: string) =>
      container.querySelector<HTMLElement>(`[data-panel="${CSS.escape(id)}"]`)!;

    it('opens with the library total, its span, fact chips and the four tiles', () => {
      render(LibraryAnalytics, { report: analyticsReportFixture() });
      const hero = screen.getByRole('region', { name: 'Library at a glance' });
      expect(within(hero).getByText('100')).toBeInTheDocument();
      expect(within(hero).getByText('8 years')).toBeInTheDocument();
      expect(hero).toHaveTextContent('2019–2026');
      for (const fact of ['2 countries', '3 places', '3 people named', '5 RAW photos', '1 Dolby Vision video']) {
        expect(within(hero).getByText(fact)).toBeInTheDocument();
      }
      for (const tile of [
        'Added in this period',
        'Storage used',
        'Saved by keeping identical files once',
        'Photos · videos',
      ]) {
        expect(within(hero).getByText(tile)).toBeInTheDocument();
      }
      expect(within(hero).getByRole('img', { name: '60% of the volume used' })).toBeInTheDocument();
    });

    it('makes every breakdown add up to the report total', () => {
      const report = analyticsReportFixture();
      const { container } = render(LibraryAnalytics, { report });
      const total = report.summary.items - report.insights!.hiddenItems;
      for (const id of ['years', 'punchcard', 'lenses', 'focal-lengths', 'orientation', 'places']) {
        expect(tableTotal(container, id)).toBe(total);
      }
      expect(tableTotal(container, 'photo-formats') + tableTotal(container, 'video-resolutions')).toBe(total);
      expect(tableTotal(container, 'cameras')).toBe(total);
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
    });

    it('notes the hidden items the breakdowns leave out, and still reconciles to what remains', () => {
      const insights = analyticsInsightsFixture({
        hiddenItems: 4,
        capturesByYear: [
          { year: 2019, count: 10 },
          { year: 2024, count: 36 },
          { year: 2026, count: 50 },
        ],
      });
      const report = analyticsReportFixture({
        insights,
        cameras: [
          { name: 'Apple iPhone 16 Pro', kind: AnalyticsCameraKind.Model, count: 76 },
          { name: null, kind: AnalyticsCameraKind.Unknown, count: 20 },
        ],
      });
      const { container } = render(LibraryAnalytics, { report });
      expect(tableTotal(container, 'cameras')).toBe(report.summary.items - insights.hiddenItems);
      expect(screen.getByRole('note')).toHaveTextContent(
        '4 hidden items are left out of the breakdowns below, so they add up to 96.',
      );
      expect(tableTotal(container, 'years')).toBe(report.summary.items - insights.hiddenItems);
    });

    it('ranks leaders and keeps catch-all rows last without setting the bar scale', () => {
      const { container } = render(LibraryAnalytics, { report: analyticsReportFixture() });
      const places = within(panel(container, 'places')).getByRole('list', { name: 'Where they were taken' });
      const rows = within(places).getAllByRole('listitem');
      expect(rows.map((row) => row.querySelector(':scope .name')!.textContent)).toEqual([
        'Banff',
        'Lisbon',
        'Everywhere else',
        'No location',
      ]);
      // "No location" (40) is larger than Banff (30), yet Banff sets the scale.
      const width = (row: Element) => row.querySelector<HTMLElement>(':scope .bar > span')!.style.width;
      expect(width(rows[0])).toBe('100%');
      expect(width(rows[3])).toBe('100%');
      expect(width(rows[1])).toBe(`${(20 / 30) * 100}%`);
      const lenses = within(panel(container, 'gear')).getByRole('list', { name: 'Favourite lenses' });
      expect(within(lenses).getAllByRole('listitem').at(-1)).toHaveTextContent('Not recorded');
    });

    it('draws captures per year, the punchcard peak, formats and coverage from the report', () => {
      const { container } = render(LibraryAnalytics, { report: analyticsReportFixture() });
      expect(
        within(panel(container, 'years')).getByRole('heading', { name: '8 years, 2019 to today' }),
      ).toBeInTheDocument();
      expect(panel(container, 'years').querySelectorAll('.an-year')).toHaveLength(8);
      expect(
        within(panel(container, 'punchcard')).getByRole('heading', { name: /Most often on Mondays around 9/ }),
      ).toBeInTheDocument();
      const formats = panel(container, 'formats');
      expect(within(formats).getByText('3 HDR videos')).toBeInTheDocument();
      expect(within(formats).getByText(/HDR is known for 8 of 10 videos/)).toBeInTheDocument();
      const coverage = within(panel(container, 'coverage'));
      expect(coverage.getByRole('img', { name: 'Located: 60%' })).toBeInTheDocument();
      expect(coverage.getByRole('img', { name: 'Described by AI: 40%' })).toBeInTheDocument();
      // faces checked and search indexed are shares of the items the session may see
      expect(coverage.getByRole('img', { name: 'Faces checked: 90%' })).toBeInTheDocument();
      expect(coverage.getByRole('img', { name: 'Search indexed: 95%' })).toBeInTheDocument();
      expect(coverage.getAllByRole('img').map((ring) => ring.getAttribute('aria-label')!.split(':', 1)[0])).toEqual([
        'Dated',
        'Located',
        'Described by AI',
        'Faces checked',
        'Search indexed',
        'Checked for damage',
      ]);
    });

    it('shows the daily heatmap with an exact-count table for the chosen date', async () => {
      const report = analyticsReportFixture();
      const { container } = render(LibraryAnalytics, { report });
      const days = panel(container, 'days');
      expect(within(days).getByRole('heading', { name: '7 captures over 7 days' })).toBeInTheDocument();
      // the accessible name starts with the visible text (WCAG 2.5.3)
      expect(within(days).getByText('View daily counts').closest('summary')!.getAttribute('aria-label')).toMatch(
        /^View daily counts/,
      );
      expect(tableTotal(container, 'calendar-captured')).toBe(7);
      await fireEvent.change(within(days).getByLabelText('Show'), { target: { value: 'uploaded' } });
      expect(within(days).getByRole('heading', { name: '4 items added over 7 days' })).toBeInTheDocument();
    });

    it('hides people and places outside the owner scope and says why', () => {
      const { container } = render(LibraryAnalytics, {
        report: analyticsReportFixture({ insights: analyticsInsightsFixture({ peopleAndPlaces: null }) }),
      });
      expect(panel(container, 'people')).toBeNull();
      expect(panel(container, 'places')).toBeNull();
      expect(screen.getByText('People and places are shown only when you view your own library.')).toBeInTheDocument();
      expect(screen.queryByText('Emma')).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Library at a glance' })).not.toHaveTextContent('countries');
    });

    it('shows the library records without inventing names it was not given', () => {
      const base = analyticsInsightsFixture();
      const { container } = render(LibraryAnalytics, {
        report: analyticsReportFixture({
          insights: { ...base, records: { ...base.records, largestFile: { bytes: 3 * 1024 ** 3, name: null } } },
        }),
      });
      const records = within(panel(container, 'records'));
      expect(records.getByText('Oldest memory')).toBeInTheDocument();
      expect(records.getByText('7 years ago')).toBeInTheDocument();
      expect(records.getByText('Busiest day')).toBeInTheDocument();
      expect(records.getByText('1:42:10')).toBeInTheDocument();
      expect(records.getByText('Name shown only to its owner')).toBeInTheDocument();
    });

    it('puts every insight breakdown in the CSV export', async () => {
      render(LibraryAnalytics, { report: analyticsReportFixture() });
      await fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
      const [blob] = downloadBlob.mock.calls[0] as [Blob, string];
      const csv = await blob.text();
      for (const section of ['Captures per year', 'Favourite lenses', 'Photo formats', 'Where they were taken']) {
        expect(csv).toContain(`"${section}"`);
      }
    });

    it('links the People panel to recognition settings for an administrator, and to People otherwise', () => {
      const { container, unmount } = render(LibraryAnalytics, { report: analyticsReportFixture() });
      expect(within(panel(container, 'people')).getByRole('link', { name: /Recognition/ })).toHaveAttribute(
        'href',
        '/user-settings?area=intelligence',
      );
      unmount();
      auth.user = { id: 'me', isAdmin: false };
      const { container: own } = render(LibraryAnalytics, { report: analyticsReportFixture() });
      expect(within(panel(own, 'people')).queryByRole('link', { name: /Recognition/ })).toBeNull();
      expect(within(panel(own, 'people')).getByRole('link', { name: /People/ })).toHaveAttribute('href', '/people');
    });

    it('splits the whole volume by what the server measured, as shares of the capacity', () => {
      const base = analyticsReportFixture();
      const { container } = render(LibraryAnalytics, {
        report: analyticsReportFixture({
          host: {
            ...base.host,
            breakdown: {
              originalsBytes: 300_000,
              previewsBytes: 100_000,
              encodedVideoBytes: 50_000,
              onOtherDisk: [],
              generatedObservedAt: '2026-09-19T00:05:00.000Z',
              databaseBytes: 30_000,
              otherBytes: 120_000,
              exceedsUsed: false,
            },
          },
        }),
      });
      const storage = within(panel(container, 'storage'));
      const legend = within(panel(container, 'storage').querySelector<HTMLElement>(':scope .an-legend')!);
      for (const part of [
        'Your photos and videos',
        'Thumbnails',
        'Videos made for playback',
        'Library data',
        'Other files on this drive',
        'Free',
      ]) {
        expect(legend.getByText(part)).toBeInTheDocument();
      }
      expect(storage.getByText('60%')).toBeInTheDocument();
      // legend shares and the centre use one denominator: 300,000 of 1,000,000 is 30.0%
      expect(storage.getByText('30.0%')).toBeInTheDocument();
      expect(tableTotal(container, 'volume-parts')).toBe(600_000);
    });

    it('still draws the volume when free space could not be read', () => {
      const base = analyticsReportFixture();
      const { container } = render(LibraryAnalytics, {
        report: analyticsReportFixture({ host: { ...base.host, freeBytes: null } }),
      });
      const storage = within(panel(container, 'storage'));
      expect(storage.queryByText(/could not be read\. /)).toBeNull();
      expect(storage.getByText('Not in use')).toBeInTheDocument();
      expect(storage.getByText('60%')).toBeInTheDocument();
      expect(storage.getByText('60.0%')).toBeInTheDocument();
      expect(storage.getByText('40.0%')).toBeInTheDocument();
    });
  });

  it('shows Library magic from what the server worked out, and links it from the bar', async () => {
    const insights = analyticsInsightsFixture({
      magic: {
        colourByMonth: [
          { month: 7, photos: 40, colour: '#4f8a3c' },
          { month: 10, photos: 30, colour: '#e8913a' },
        ],
        light: { goldenMorning: 10, goldenEvening: 30, blueHour: 5, daylight: 50, night: 5 },
        seasons: { spring: 10, summer: 60, autumn: 20, winter: 10 },
        topTags: [{ name: 'Hiking', count: 12 }],
        farAndWide: {
          travelledKm: 80_150,
          farthest: { km: 12_000, place: 'Sydney, Australia' },
          northernmost: { latitude: 51.2, place: 'Banff, Canada' },
          southernmost: { latitude: -33.9, place: 'Sydney, Australia' },
          highest: { metres: 2350, place: 'Lake Louise, Canada' },
        },
        underTheHood: { searchVectors: 1000, faceVectors: 500, previews: 2000, databaseRows: 90_000 },
        shutter: [{ camera: 'Canon EOS R6', count: 48_210 }],
        seen: {
          described: 120,
          labels: [
            { id: AnalyticsSeenLabel.Mountains, count: 60 },
            { id: AnalyticsSeenLabel.Lakes, count: 40 },
            { id: AnalyticsSeenLabel.People, count: 20 },
          ],
        },
      },
    });
    render(LibraryAnalytics, { report: analyticsReportFixture({ insights }) });
    expect(screen.getByRole('heading', { name: 'Things only your server knows' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Green in July, orange in October' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '40% of your photos were taken in golden hour' })).toBeInTheDocument();
    expect(screen.getByText(/You’re a sunset person: 75%/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Summer is your season' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: '80,150 km between your photos, 2× around the Earth' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '1.5K AI vectors make search and faces instant' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Mountains, Lakes, and People, most of all' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Your Canon EOS R6 has fired 48,210 times' })).toBeInTheDocument();
    expect(screen.getByText('Lake Louise, Canada')).toBeInTheDocument();
    expect(screen.getByText('2,350 m')).toBeInTheDocument();
    const bar = await screen.findByRole('navigation', { name: 'Sections of this page' });
    expect(await within(bar).findByRole('link', { name: 'Magic' })).toHaveAttribute('href', '#an-magic');
  });

  it('says in 2.0 when the library was counted, and only when that was last night (FL-2499)', () => {
    const isV2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    const base = analyticsReportFixture();
    const report = (observed: Date) =>
      analyticsReportFixture({
        generatedAt: new Date(2026, 8, 19, 14).toISOString(),
        history: { ...base.history, state: AnalyticsState.Measured, lastObservedAt: observed.toISOString() },
      });
    const { unmount } = render(LibraryAnalytics, { report: report(new Date(2026, 8, 19, 0, 5)) });
    expect(screen.getByText(/Counted last night\./)).toBeInTheDocument();
    expect(screen.queryByText('Live')).not.toBeInTheDocument();
    unmount();

    for (const observed of [
      new Date(2026, 8, 19, 13),
      new Date(2026, 8, 19, 7, 30),
      new Date(2026, 8, 18, 19),
      new Date(2026, 8, 18, 0, 5),
    ]) {
      const view = render(LibraryAnalytics, { report: report(observed) });
      expect(screen.queryByText(/Counted last night\./)).not.toBeInTheDocument();
      view.unmount();
    }
    isV2.mockRestore();
  });
});
