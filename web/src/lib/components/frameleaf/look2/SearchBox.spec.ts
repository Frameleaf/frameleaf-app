import { SearchMatchKind, SearchMatchStatus, type EverywhereSearchResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery, readSearchLocation, type DiscoveryQuery } from '$lib/components/discovery/query';
import type { CommandItem } from '$lib/frameleaf/command-palette';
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
const open = (query: DiscoveryQuery = emptyDiscoveryQuery(), results = false, commandIndex: CommandItem[] = []) => {
  const props = {
    open: true,
    query,
    results,
    commandIndex,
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
    expect(went()).toMatchObject({ text: '', filter: { isFavorite: { eq: true } } });
  });

  it('counts photos like this one by their likeness, not the whole library (FL-2484 review)', async () => {
    sdkMock.searchSmartStatistics.mockResolvedValue({ total: 7, capped: false } as never);
    sdkMock.searchSmart.mockResolvedValue({ assets: { items: [] } } as never);
    open({ ...emptyDiscoveryQuery(), mode: 'smart', queryAssetId: '00000000-0000-4000-8000-000000000001' }, true);
    await fireEvent.input(screen.getByRole('combobox'), { target: { value: 'is:favorite' } });
    await waitFor(() => expect(sdkMock.searchSmart).toHaveBeenCalled());
    expect(sdkMock.searchAssets).not.toHaveBeenCalled();
  });

  it('refuses a third word to leave out, and searches for nothing until one is gone', async () => {
    open();
    const input = screen.getByRole('combobox');
    await fireEvent.input(input, { target: { value: 'beach -dog -cat -boat' } });
    expect(await screen.findByText('frameleaf_search2_two_words_left_out')).toBeInTheDocument();
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(goto).not.toHaveBeenCalled();
    await fireEvent.input(input, { target: { value: 'beach -dog -cat' } });
    expect(screen.queryByText('frameleaf_search2_two_words_left_out')).not.toBeInTheDocument();
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(searchWords(went()!)).toMatchObject({ text: 'beach', excluded: ['dog', 'cat'] });
  });

  it('keeps the chosen row chosen while the photos arrive', async () => {
    let arrive!: (value: EverywhereSearchResponseDto) => void;
    sdkMock.searchEverywhere.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    open(emptyDiscoveryQuery(), false, [
      {
        id: 'pages:beaches',
        group: 'pages',
        title: 'Beaches',
        subtitle: '',
        icon: '',
        shortcut: '',
        keywords: '',
        haystack: '',
        folded: 'beaches',
        href: '/beaches',
      },
    ]);
    const input = screen.getByRole('combobox');
    await fireEvent.input(input, { target: { value: 'beach' } });
    await waitFor(() => expect(sdkMock.searchEverywhere).toHaveBeenCalled());
    await fireEvent.keyDown(input, { key: 'ArrowUp' });
    const chosen = () => screen.getAllByRole('option').find((row) => row.getAttribute('aria-selected') === 'true')!;
    expect(chosen()).toHaveTextContent('Beaches');
    arrive(
      answer({
        items: [{ asset: { id: 'photo', originalFileName: 'beach.jpg', type: 'IMAGE' }, matches: [] }] as never,
      }),
    );
    await waitFor(() => expect(document.querySelector('.fl2-hits img')).not.toBeNull());
    expect(chosen()).toHaveTextContent('Beaches');
  });

  it('drops the count of the words before when a search fails', async () => {
    open();
    const input = screen.getByRole('combobox');
    await fireEvent.input(input, { target: { value: 'beach' } });
    await waitFor(() => expect(screen.getAllByText('frameleaf_search_results_count').length).toBeGreaterThan(0));
    sdkMock.searchEverywhere.mockRejectedValue(new Error('down'));
    await fireEvent.input(input, { target: { value: 'beach hut' } });
    await screen.findByRole('alert');
    expect(screen.queryByText('frameleaf_search_results_count')).not.toBeInTheDocument();
  });
});
