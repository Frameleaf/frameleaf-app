import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery, type DiscoveryQuery } from '$lib/components/discovery/query';
import QuickFilters from '$lib/components/frameleaf/QuickFilters.svelte';
import { libraryView } from '$lib/frameleaf/library-view.svelte';
import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';

const flags = vi.hoisted(() => ({ value: { search: true, assistant: true } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: flags }));

const months = [
  { year: 2025, month: 6, assetCount: 10 },
  { year: 2025, month: 8, assetCount: 30 },
  { year: 2026, month: 2, assetCount: 40 },
];
const withFilter = (filter: DiscoveryQuery['filter']): DiscoveryQuery => ({ ...emptyDiscoveryQuery(), filter });
const bars = () =>
  within(screen.getByRole('group', { name: /^frameleaf_quick_filters_(years|months)/ })).getAllByRole('button');

describe('QuickFilters', () => {
  beforeEach(() => {
    flags.value = { search: true, assistant: true };
    vi.spyOn(savedSearchesStore, 'load').mockResolvedValue();
    savedSearchesStore.list = [];
    libraryView.set({ quickFilterButtons: ['favorites', 'topRated', 'videos', 'ask'] });
  });

  it('sets and clears its one condition and leaves the others alone', async () => {
    const onApply = vi.fn();
    const { rerender } = render(QuickFilters, {
      query: withFilter({ rating: { gte: 4 } }),
      months,
      onApply,
      onOpenSearch: vi.fn(),
    });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_favorites' }));
    expect(onApply).toHaveBeenLastCalledWith(withFilter({ rating: { gte: 4 }, isFavorite: { eq: true } }));

    await rerender({ query: withFilter({ rating: { gte: 4 }, isFavorite: { eq: true } }) });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_favorites', pressed: true }));
    expect(onApply).toHaveBeenLastCalledWith(withFilter({ rating: { gte: 4 } }));
  });

  it('opens the assistant from Ask, and has no Ask while the assistant is off', async () => {
    const { unmount } = render(QuickFilters, {
      query: emptyDiscoveryQuery(),
      months,
      onApply: vi.fn(),
      onOpenSearch: vi.fn(),
    });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_ask' }));
    expect(goto).toHaveBeenCalledWith('/search?assistant=1');
    unmount();

    flags.value = { search: true, assistant: false };
    render(QuickFilters, { query: emptyDiscoveryQuery(), months, onApply: vi.fn(), onOpenSearch: vi.fn() });
    expect(screen.queryByRole('button', { name: 'frameleaf_quick_filters_ask' })).not.toBeInTheDocument();
  });

  it('leaves out Favorites on the Favorites page', () => {
    render(QuickFilters, {
      query: emptyDiscoveryQuery(),
      destination: { kind: 'favorites' },
      months,
      onApply: vi.fn(),
      onOpenSearch: vi.fn(),
    });
    expect(screen.queryByRole('button', { name: 'frameleaf_quick_filters_favorites' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'frameleaf_quick_filters_videos' })).toBeInTheDocument();
  });

  it('keeps the chart when a month is chosen: asks for the undated months and goes back to the year', async () => {
    sdkMock.getTimeBuckets.mockResolvedValue([
      { timeBucket: '2025-06-01', count: 10 },
      { timeBucket: '2025-08-01', count: 30 },
      { timeBucket: '2026-02-01', count: 40 },
    ]);
    const onApply = vi.fn();
    const { rerender } = render(QuickFilters, { query: emptyDiscoveryQuery(), months, onApply, onOpenSearch: vi.fn() });
    await fireEvent.click(bars()[0]);
    expect(onApply).toHaveBeenLastCalledWith(withFilter({ takenAt: { gte: '2025-01-01', lte: '2025-12-31' } }));

    // the timeline now holds August alone; the chart still has the whole year
    await rerender({
      query: withFilter({ takenAt: { gte: '2025-08-01', lte: '2025-08-31' } }),
      months: [months[1]],
      monthsQuery: { withStacked: true },
    });
    await waitFor(() => expect(sdkMock.getTimeBuckets).toHaveBeenCalledOnce());
    await waitFor(() => expect(bars()).toHaveLength(2));
    expect(bars()[1]).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(bars()[1]);
    expect(onApply).toHaveBeenLastCalledWith(withFilter({ takenAt: { gte: '2025-01-01', lte: '2025-12-31' } }));
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_all_years' }));
    expect(onApply).toHaveBeenLastCalledWith(withFilter({}));
  });

  it('keeps the chart while the timeline loads, and empties it when nothing is left', async () => {
    const { rerender } = render(QuickFilters, {
      query: emptyDiscoveryQuery(),
      months,
      onApply: vi.fn(),
      onOpenSearch: vi.fn(),
    });
    await rerender({ months: [], loading: true });
    expect(bars()).toHaveLength(2);
    await rerender({ loading: false });
    expect(screen.queryByRole('group', { name: 'frameleaf_quick_filters_years' })).not.toBeInTheDocument();
  });

  it('opens a pinned similar-photo search even when its filters and photo are already in the query', async () => {
    const saved = { ...withFilter({ rating: { gte: 4 } }), queryAssetId: '11111111-1111-4111-8111-111111111111' };
    savedSearchesStore.list = [{ name: 'Like this', query: saved as unknown as Record<string, unknown>, pinned: true }];
    const onOpenSearch = vi.fn();
    render(QuickFilters, { query: saved, months, onApply: vi.fn(), onOpenSearch });
    await fireEvent.click(screen.getByRole('button', { name: 'Like this', pressed: false }));
    expect(onOpenSearch).toHaveBeenLastCalledWith(saved);
  });

  it('never sends more buttons than the server keeps', async () => {
    const unknown = Array.from({ length: 49 }, (_, index) => `later-${index}`);
    libraryView.set({ quickFilterButtons: ['favorites', ...unknown] });
    render(QuickFilters, { query: emptyDiscoveryQuery(), months, onApply: vi.fn(), onOpenSearch: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_choose' }));
    await fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'frameleaf_quick_filters_videos' }));
    expect(libraryView.value.quickFilterButtons).toEqual([...unknown.slice(1), 'favorites', 'videos']);
  });

  it('chooses the buttons and pins a saved search', async () => {
    const saved = withFilter({ city: { eq: 'Banff' } });
    savedSearchesStore.list = [{ name: 'Banff', query: saved as unknown as Record<string, unknown>, pinned: true }];
    const pin = vi.spyOn(savedSearchesStore, 'pin').mockResolvedValue(true);
    const onOpenSearch = vi.fn();
    render(QuickFilters, { query: emptyDiscoveryQuery(), months, onApply: vi.fn(), onOpenSearch });
    await fireEvent.click(screen.getByRole('button', { name: 'Banff' }));
    expect(onOpenSearch).toHaveBeenLastCalledWith(saved);

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_quick_filters_choose' }));
    await fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'frameleaf_quick_filters_videos' }));
    expect(libraryView.value.quickFilterButtons).toEqual(['favorites', 'topRated', 'ask']);
    await fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Banff' }));
    expect(pin).toHaveBeenCalledWith('Banff', false);
  });
});
