import { SearchMatchKind, SearchMatchStatus, type EverywhereSearchResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery, readSearchLocation, type DiscoveryQuery } from '$lib/components/discovery/query';
import { buildSearch, foundInOf, searchWords } from '$lib/frameleaf/search-picks';
import SearchBox from './SearchBox.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { search: true, smartSearch: true, askSearch: true } },
}));

const answer = (over: Partial<EverywhereSearchResponseDto> = {}) =>
  ({
    total: 12,
    capped: false,
    kinds: Object.values(SearchMatchKind).map((kind) => ({
      kind,
      status: SearchMatchStatus.Ready,
      count: 0,
      capped: false,
    })),
    items: [],
    nextCursor: null,
    ...over,
  }) as EverywhereSearchResponseDto;
const open = (query: DiscoveryQuery = emptyDiscoveryQuery(), results = false) => {
  const props = {
    open: true,
    query,
    results,
    commandIndex: [],
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onCommand: vi.fn(),
    onOpenPalette: vi.fn(),
  };
  render(SearchBox, props);
  return props;
};
const went = () => {
  const location = readSearchLocation(new URL(String(vi.mocked(goto).mock.lastCall?.[0]), 'http://localhost'));
  return location.kind === 'discovery' ? location.query : undefined;
};

describe('SearchBox (FL-2484)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(goto).mockResolvedValue();
    localStorage.clear();
    Element.prototype.scrollIntoView ??= () => {};
    Element.prototype.scrollTo ??= () => {};
    sdkMock.searchEverywhere.mockResolvedValue(answer());
  });

  it('looks everywhere for what was typed when Enter is pressed', async () => {
    const { onClose } = open();
    const input = screen.getByRole('combobox');
    await fireEvent.input(input, { target: { value: 'beach -dog' } });
    await waitFor(() =>
      expect(sdkMock.searchEverywhere).toHaveBeenCalledWith(
        expect.objectContaining({ everywhereSearchDto: expect.objectContaining({ query: 'beach' }) }),
        expect.anything(),
      ),
    );
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(searchWords(went()!)).toMatchObject({ text: 'beach', excluded: ['dog'] });
    expect(foundInOf(went()!)).toBe('all');
    expect(onClose).toHaveBeenCalled();
  });

  it('looks in one place when that is pressed', async () => {
    open();
    await fireEvent.input(screen.getByRole('combobox'), { target: { value: 'beach' } });
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_search2_in_text' }));
    expect(foundInOf(went()!)).toBe(SearchMatchKind.Text);
  });

  it('says that finding by what photos show is off, and that a search failed, with a retry', async () => {
    sdkMock.searchEverywhere.mockResolvedValue(
      answer({ kinds: [{ kind: SearchMatchKind.Shows, status: SearchMatchStatus.Off, count: 0, capped: false }] }),
    );
    open();
    const input = screen.getByRole('combobox');
    await fireEvent.input(input, { target: { value: 'beach' } });
    expect(await screen.findByText('frameleaf_search_meaning_off')).toBeInTheDocument();
    sdkMock.searchEverywhere.mockRejectedValue(new Error('down'));
    await fireEvent.input(input, { target: { value: 'beach hut' } });
    const before = sdkMock.searchEverywhere.mock.calls.length;
    await fireEvent.click(await screen.findByRole('button', { name: 'retry' }));
    await waitFor(() => expect(sdkMock.searchEverywhere.mock.calls.length).toBeGreaterThan(before));
  });

  it('takes the last label off with Backspace in the empty box', async () => {
    open(
      buildSearch({ ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } }, { text: 'beach' }, 'all'),
      true,
    );
    await fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Backspace' });
    await waitFor(() => expect(screen.queryByText('“beach”')).not.toBeInTheDocument());
  });
});
