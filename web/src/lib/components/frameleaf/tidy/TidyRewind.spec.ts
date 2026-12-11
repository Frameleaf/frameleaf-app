import type { TidyRewindItemDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../i18n/en.json';
import TidyRewind from './TidyRewind.svelte';

vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { trashDays: 30 } },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { trash: true } },
}));

/** Tidy › Rewind (FL-971): one photo at a time, each press applied at once, Undo and Undo all. */
const photo = (id: string, year: number, extra: Partial<TidyRewindItemDto> = {}): TidyRewindItemDto => ({
  id,
  year,
  localDateTime: `${year}-12-10T10:14:00.000Z`,
  isFavorite: false,
  wasFavorite: false,
  decision: null,
  city: 'Jasper',
  bytes: 4_000_000,
  ...extra,
});
const ITEMS = [photo('p1', 2025), photo('p2', 2025, { wasFavorite: true, isFavorite: true }), photo('p3', 2023)];
const totals = {
  date: '2026-12-10',
  total: 3,
  years: [
    { year: 2025, count: 2 },
    { year: 2023, count: 1 },
  ],
  decided: 0,
  kept: 0,
  favourited: 0,
  trashed: 0,
  trashedBytes: 0,
};
const decided = (decision: string, assetIds: string[]) => ({
  tidyRewindDecideDto: { date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), assetIds, decision },
});

describe('Tidy Rewind (FL-971)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getTidyRewind.mockResolvedValue({ totals, items: ITEMS });
    sdkMock.decideTidyRewind.mockResolvedValue({ count: 1 });
    sdkMock.getBaseUrl.mockReturnValue('/api');
  });

  it('applies K, F and Delete at once, undoes with Z, and lands on the done screen', async () => {
    render(TidyRewind);

    expect(await screen.findByText('1 of 3')).toBeInTheDocument();
    expect(screen.getByText('0 done')).toBeInTheDocument();

    await fireEvent.keyDown(globalThis, { key: 'k' });
    await waitFor(() => expect(sdkMock.decideTidyRewind).toHaveBeenCalledWith(decided('keep', ['p1'])));
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    expect(screen.getByText('Already a favourite')).toBeInTheDocument();

    await fireEvent.keyDown(globalThis, { key: 'f' });
    await waitFor(() => expect(sdkMock.decideTidyRewind).toHaveBeenCalledWith(decided('favourite', ['p2'])));

    await fireEvent.keyDown(globalThis, { key: 'z', metaKey: true });
    await waitFor(() => expect(sdkMock.decideTidyRewind).toHaveBeenCalledWith(decided('undo', ['p2'])));
    expect(screen.getByText('2 of 3')).toBeInTheDocument();

    await fireEvent.keyDown(globalThis, { key: 'ArrowRight' });
    expect(screen.getByText('3 of 3')).toBeInTheDocument();
    await fireEvent.keyDown(globalThis, { key: 'Backspace' });
    await waitFor(() => expect(sdkMock.decideTidyRewind).toHaveBeenCalledWith(decided('trash', ['p3'])));
    // The skipped photo comes round again before the done screen.
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /Keep/ }));

    expect(await screen.findByText(/^That’s /)).toBeInTheDocument();
    expect(screen.getByText('Trash keeps them for 30 days. Nothing is removed from your phone.')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Undo all' }));
    await waitFor(() => expect(sdkMock.decideTidyRewind).toHaveBeenCalledWith(decided('undo', ['p1', 'p3', 'p2'])));
    expect(
      screen.getByText('Everything is back as it was. Nothing is in the trash, and no favourites were added.'),
    ).toBeInTheDocument();
  });

  it('picks up where today left off, and says when there are no photos', async () => {
    sdkMock.getTidyRewind.mockResolvedValueOnce({
      totals,
      items: ITEMS.map((item) => ({ ...item, decision: 'keep' })),
    });
    const { unmount } = render(TidyRewind);
    expect(await screen.findByRole('button', { name: 'Undo all' })).toBeInTheDocument();
    unmount();

    sdkMock.getTidyRewind.mockResolvedValueOnce({ totals: { ...totals, total: 0, years: [] }, items: [] });
    render(TidyRewind);
    expect(await screen.findByText(/^No photos from /)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Tidy' })).toBeInTheDocument();
  });
});
