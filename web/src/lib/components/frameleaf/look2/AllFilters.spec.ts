import { SearchFacetField, type SearchFilter } from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { emptyDiscoveryQuery, type DiscoveryQuery } from '$lib/components/discovery/query';
import { emptyFilterPanelOptions } from '$lib/frameleaf/search-options';
import AllFilters from './AllFilters.svelte';

const id = '00000000-0000-4000-8000-000000000001';
const show = (filter: SearchFilter = {}, counted = true) => {
  const onChange = vi.fn<(query: DiscoveryQuery) => void>();
  render(AllFilters, {
    query: { ...emptyDiscoveryQuery(), filter },
    options: { ...emptyFilterPanelOptions(), cities: ['Banff'] },
    facets: {
      [SearchFacetField.City]: [{ value: 'Banff', label: null, count: 1234 }],
      [SearchFacetField.Community]: [{ value: 'Kensington', label: null, count: 3 }],
      [SearchFacetField.Sensitivity]: [{ value: 'flagged', label: null, count: 2 }],
    } as never,
    months: [],
    counted,
    section: 'places',
    onChange,
    onClose: vi.fn(),
    onSave: vi.fn(),
  } as never);
  return onChange;
};
const find = (words: string) => fireEvent.input(screen.getByRole('searchbox'), { target: { value: words } });

describe('AllFilters (FL-2484)', () => {
  it('looks for a value, or leaves it out, with how many there are', async () => {
    const onChange = show();
    const row = screen.getByRole('button', { name: /^Banff/ });
    expect(within(row).getByText('1,234')).toBeInTheDocument();
    await fireEvent.click(row);
    expect(onChange.mock.lastCall![0].filter).toEqual({ city: { eq: 'Banff' } });
    await fireEvent.click(screen.getAllByRole('button', { name: 'frameleaf_search2_leave_out' })[0]);
    expect(onChange.mock.lastCall![0].filter).toEqual({ city: { ne: 'Banff' } });
  });

  it('hides the numbers while they leave out the words searched for', () => {
    show({}, false);
    expect(screen.getByRole('button', { name: 'Banff' })).toBeInTheDocument();
    expect(screen.queryByText('1,234')).not.toBeInTheDocument();
  });

  it('finds a choice in any section, and says when there is none', async () => {
    const onChange = show();
    await find('kensing');
    await fireEvent.click(screen.getByRole('button', { name: /^Kensington/ }));
    expect(onChange.mock.lastCall![0].filter).toEqual({ community: { eq: 'Kensington' } });
    await find('zzz');
    expect(screen.getByText('frameleaf_search2_nothing_called')).toBeInTheDocument();
  });

  it('keeps showing a picked value nothing matches, and clears everything', async () => {
    const onChange = show({ city: { eq: 'Atlantis' }, tagIds: { any: [id] } });
    expect(screen.getByRole('button', { name: /^Atlantis/ })).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'reset' }));
    expect(onChange.mock.lastCall![0].filter).toEqual({});
  });

  it('says which lists are open, so only they are counted (FL-2484 review)', async () => {
    const onNeed = vi.fn();
    render(AllFilters, {
      query: emptyDiscoveryQuery(),
      options: emptyFilterPanelOptions(),
      facets: {},
      months: [],
      section: 'places',
      onChange: vi.fn(),
      onClose: vi.fn(),
      onSave: vi.fn(),
      onNeed,
    } as never);
    const [fields] = onNeed.mock.lastCall!;
    expect(fields).toContain(SearchFacetField.City);
    expect(fields).not.toContain(SearchFacetField.DescriptionStatus);
    await find('a');
    expect(onNeed.mock.lastCall![0]).toContain(SearchFacetField.DescriptionStatus);
  });
});
