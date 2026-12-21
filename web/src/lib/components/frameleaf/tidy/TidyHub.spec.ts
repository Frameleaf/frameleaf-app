import type { TidySummaryDto } from '@frameleaf/sdk';
import { render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../i18n/en.json';
import TidyHub from './TidyHub.svelte';

vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { trashDays: 30 } },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { trash: true } },
}));

/** Tidy hub (FL-971, FL-975): Freed so far, today's Rewind and the piles that have something in them. */
const queue = (key: string, count: number, bytes: number, available = true) => ({ key, count, bytes, available });
const summary = (overrides: Partial<TidySummaryDto> = {}): TidySummaryDto => ({
  rewind: {
    date: '2026-12-10',
    total: 46,
    years: [
      { year: 2025, count: 7 },
      { year: 2024, count: 6 },
    ],
    decided: 0,
    kept: 0,
    favourited: 0,
    trashed: 0,
    trashedBytes: 0,
  },
  queues: [
    queue('videos', 18, 21_600_000_000),
    queue('blurry', 0, 0),
    queue('screenshots', 46, 120_000_000),
    queue('documents', 52, 176_000_000),
    queue('memes', 0, 0, false),
    queue('bursts', 0, 0),
  ],
  freed: { bytes: 14_200_000_000, since: '2026-01-04T10:00:00.000Z', inTrashBytes: 2_100_000_000 },
  ...overrides,
});

const review = (same: number, alike: number, bestBytes: number) => ({
  same: { groups: same, editable: same },
  alike: { groups: alike, editable: alike },
  bestGroups: same,
  bestCopies: same * 3,
  bestBytes,
});

describe('Tidy hub (FL-975)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getTidySummary.mockResolvedValue(summary());
    sdkMock.getTidyRewind.mockResolvedValue({ totals: summary().rewind, items: [] });
    sdkMock.getDuplicateReviewSummary.mockResolvedValue(review(40, 12, 3_400_000_000));
    sdkMock.getTidyLane.mockResolvedValue({
      lane: 'videos',
      total: 0,
      bytes: 0,
      available: true,
      items: [],
      nextPage: null,
    });
    sdkMock.getBaseUrl.mockReturnValue('/api');
  });

  it('shows the piles in order, hides empty ones, and says when one needs Visual search', async () => {
    render(TidyHub);

    const room = await screen.findByRole('region', { name: 'Make room' });
    const names = within(room)
      .getAllByRole('strong')
      .map((element) => element.textContent);
    expect(names).toEqual([
      'Duplicates',
      'Large videos',
      'Screenshots',
      'Receipts and documents',
      'Memes and downloads',
    ]);
    expect(within(room).getByText('Needs Visual search')).toBeInTheDocument();
    expect(within(room).getByText(/Together: about 25 GB\./)).toBeInTheDocument();
    expect(screen.getByText('16 GB')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start' })).toHaveAttribute('href', '/tidy/rewind');
    expect(screen.getByRole('link', { name: /Large videos/ })).toHaveAttribute('href', '/tidy/lanes/videos');
    expect(sdkMock.getTidySummary).toHaveBeenCalledWith({ date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });

  it('counts the groups Duplicates lists, not the copies it would remove (FL-2130)', async () => {
    sdkMock.getDuplicateReviewSummary.mockResolvedValue(review(1, 1, 1_000_000));
    render(TidyHub);

    const card = await screen.findByRole('link', { name: /Duplicates/ });
    expect(card).toHaveTextContent(/2 groups to review\s*· could free 1 MB/);
  });

  it('counts the first move to trash in Freed so far straight away, and says it is still in the trash', async () => {
    const today = new Date().toISOString();
    sdkMock.getTidySummary.mockResolvedValue(summary({ freed: { bytes: 0, since: today, inTrashBytes: 42_000_000 } }));
    render(TidyHub);

    const freed = await screen.findByRole('group', { name: 'Freed so far' });
    expect(within(freed).getByRole('strong')).toHaveTextContent('42 MB');
    const day = new Date(today).toLocaleDateString('en', { month: 'long', day: 'numeric' });
    expect(within(freed).getByText(`since ${day} · 42 MB of it still in the trash`)).toBeInTheDocument();
  });

  // FL-2237: a 6 KB screenshot "could free 1 MB"; small piles say their real size
  it('says how much a small pile could free, below a megabyte', async () => {
    sdkMock.getTidySummary.mockResolvedValue(summary({ queues: [queue('screenshots', 1, 6104)] }));
    sdkMock.getDuplicateReviewSummary.mockResolvedValue(review(0, 2, 399_003));
    render(TidyHub);

    expect(await screen.findByRole('link', { name: /Screenshots/ })).toHaveTextContent(/could free 6\.1 KB/);
    expect(screen.getByRole('link', { name: /Duplicates/ })).toHaveTextContent(/could free 399 KB/);
    expect(screen.getByText(/Together: about 405 KB\./)).toBeInTheDocument();
  });

  it("says when today's Rewind is done", async () => {
    sdkMock.getTidySummary.mockResolvedValue(
      summary({
        rewind: { ...summary().rewind, decided: 46, kept: 31, favourited: 8, trashed: 7, trashedBytes: 41_000_000 },
      }),
    );
    render(TidyHub);

    expect(await screen.findByText('Today’s Rewind is done')).toBeInTheDocument();
    expect(screen.getByText(/^31 kept, 8 favourites, 7 moved to trash\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See what you chose' })).toBeInTheDocument();
  });

  it('says there is nothing to tidy when Rewind and every pile are empty', async () => {
    sdkMock.getTidySummary.mockResolvedValue(
      summary({
        rewind: { ...summary().rewind, total: 0, years: [] },
        queues: [queue('videos', 0, 0)],
      }),
    );
    sdkMock.getDuplicateReviewSummary.mockResolvedValue(review(0, 0, 0));
    render(TidyHub);

    expect(await screen.findByText('Nothing to tidy today')).toBeInTheDocument();
  });

  it('offers Try again when Tidy cannot load', async () => {
    sdkMock.getTidySummary.mockRejectedValue(new Error('offline'));
    render(TidyHub);

    expect(await screen.findByText('Couldn’t load Tidy just now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
