import { SearchMatchKind, SearchMatchStatus, type SearchMatchKindResultDto } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { emptyDiscoveryQuery, type DiscoveryQuery } from '$lib/components/discovery/query';
import { libraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
import SearchHead from './SearchHead.svelte';

const kinds = (shows: SearchMatchStatus): SearchMatchKindResultDto[] => [
  { kind: SearchMatchKind.Shows, status: shows, count: 0, capped: false },
  { kind: SearchMatchKind.Places, status: SearchMatchStatus.Ready, count: 1200, capped: false },
];
const show = (props: Record<string, unknown> = {}) => {
  const onQuery = vi.fn<(query: DiscoveryQuery) => void>();
  render(SearchHead, {
    query: { ...emptyDiscoveryQuery(), text: 'calgary', mode: 'smart', foundIn: 'all' },
    everyday: true,
    words: true,
    kinds: kinds(SearchMatchStatus.Unavailable),
    count: { total: 1234, capped: false },
    loaded: 10,
    sort: 'captured-desc',
    layout: 'browse',
    selecting: false,
    filtersOpen: false,
    onQuery,
    onSave: vi.fn(),
    ...props,
  } as never);
  return onQuery;
};

describe('SearchHead (FL-2484)', () => {
  it('says how many were found in each place, and looks in only one of them', async () => {
    const onQuery = show();
    expect(screen.getByText('1,234')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /1,200/ }));
    expect(onQuery.mock.lastCall![0]).toMatchObject({ text: 'calgary', foundIn: 'places' });
  });

  it('says when finding photos by what they show cannot answer', () => {
    show();
    expect(screen.getByTestId('search-meaning-off')).toHaveTextContent('frameleaf_search2_shows_unavailable');
  });

  it('offers no place to look in, and no note, for a search without words', () => {
    show({ words: false, kinds: [] });
    expect(screen.queryByRole('group', { name: 'frameleaf_search2_found_in' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('search-meaning-off')).not.toBeInTheDocument();
  });

  it('keeps the photo size and the list in View', async () => {
    const onLayout = vi.fn();
    show({ onLayout });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view' }));
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_view_size_large' }));
    expect(libraryGridPreferences.thumbnailSize).toBe(260);
    await fireEvent.click(screen.getByRole('button', { name: 'list' }));
    expect(onLayout).toHaveBeenCalledWith('list');
  });

  it('offers no saving where a search cannot be saved', () => {
    show({ onSave: undefined });
    expect(screen.queryByRole('button', { name: 'frameleaf_search_save_search' })).not.toBeInTheDocument();
  });
});
