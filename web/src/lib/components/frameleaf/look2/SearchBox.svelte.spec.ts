import { SearchMatchKind, SearchMatchStatus, type EverywhereSearchResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery, readSearchLocation, type DiscoveryQuery } from '$lib/components/discovery/query';
import type { CommandItem } from '$lib/frameleaf/command-palette';
import { pageFinder, type PageFinder } from '$lib/frameleaf/page-finder.svelte';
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

  describe('on a page of albums, people or places (FL-2499)', () => {
    let leave: () => void;
    const people = ['Grandma Ruth', 'Maya', 'Theo'];
    const opened = vi.fn();
    const page = (over: Partial<PageFinder> = {}) => {
      let filter = $state('');
      const finder = {
        kind: 'people' as const,
        narrows: true,
        get text() {
          return filter;
        },
        set text(value: string) {
          filter = value;
        },
        get found() {
          return people
            .filter((name) => name.toLowerCase().includes(filter.toLowerCase()))
            .map((name) => ({ id: name, label: name, run: () => opened(name) }));
        },
        ...over,
      };
      leave = pageFinder.offer(finder);
      return finder;
    };
    afterEach(() => leave());
    const labels = () => screen.getAllByRole('option').map(({ textContent }) => textContent?.trim());

    it('narrows the page as it is typed, lists what is there first, and opens it with Enter', async () => {
      const finder = page();
      const { onClose } = open();
      const box = screen.getByPlaceholderText('frameleaf_search2_find_people');
      await fireEvent.input(box, { target: { value: 'ma' } });
      expect(finder.text).toBe('ma');
      expect(labels().slice(0, 3)).toEqual(['Maya', 'Grandma Ruth', 'frameleaf_albums_show_all']);
      expect(labels()[3]).toContain('frameleaf_search2_search_all');

      await fireEvent.keyDown(box, { key: 'Enter' });
      expect(opened).toHaveBeenCalledWith('Maya');
      expect(onClose).toHaveBeenCalled();
      expect(goto).not.toHaveBeenCalled();
      await waitFor(() => expect(finder.text).toBe(''));
    });

    it('leaves the page narrowed with “Show all”, until the page or the box is cleared', async () => {
      const finder = page();
      open();
      const box = screen.getByRole('combobox');
      await fireEvent.input(box, { target: { value: 'ma' } });
      await fireEvent.click(screen.getByRole('option', { name: 'frameleaf_albums_show_all' }));
      expect(finder.text).toBe('ma');
      expect(box).toHaveValue('ma');
      finder.text = '';
      await waitFor(() => expect(box).toHaveValue(''));
    });

    it('takes on the words a page arrives with, and lets go of them when it is left', async () => {
      const finder = page();
      finder.text = 'Theo';
      open();
      await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('Theo'));
      leave();
      await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue(''));
      expect(screen.getByPlaceholderText('frameleaf_look_search')).toBeInTheDocument();
      expect(finder.text).toBe('Theo');
    });

    it('is still the library’s search with ⌘⏎', async () => {
      page();
      open();
      const box = screen.getByRole('combobox');
      await fireEvent.input(box, { target: { value: 'ma' } });
      await fireEvent.keyDown(box, { key: 'Enter', metaKey: true });
      expect(went()?.text).toBe('ma');
    });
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
