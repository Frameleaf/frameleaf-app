import {
  AssetVisibility,
  SearchAskMode,
  getPerson,
  getPet,
  getTagById,
  askSearch,
  searchAssets,
  searchEverywhere,
  SearchMatchKind,
  searchSmart,
  updateMyPreferences,
  type SearchResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { discoveryUrl, emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { resetFilterEntityNameCache } from '$lib/frameleaf/filter-entity-names';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { Route } from '$lib/route';
import { handleError } from '$lib/utils/handle-error';
import { assetFactory } from '@test-data/factories/asset-factory';
import { personFactory } from '@test-data/factories/person-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { moments } from '@test-data/mocks/video-moments.svelte';
import SearchPage from './+page.svelte';

const flags = $state({ search: true, smartSearch: false, askSearch: true, assistant: false });
const navigation = vi.hoisted(() => ({ goto: vi.fn(), afterNavigate: vi.fn() }));
const state = $state({
  url: new URL('http://localhost/search'),
  route: { id: '/(user)/search/[[photos=photos]]/[[assetId=id]]' },
  params: {},
});
vi.mock('$app/navigation', () => navigation);
vi.mock('$app/state', () => ({
  get page() {
    return state;
  },
}));
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getPerson: vi.fn(),
  getPet: vi.fn(),
  getTagById: vi.fn(),
  searchAssets: vi.fn(),
  searchEverywhere: vi.fn(),
  searchSmart: vi.fn(),
  askSearch: vi.fn(),
  updateMyPreferences: vi.fn(),
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: {
    get value() {
      return flags;
    },
  },
}));
vi.mock('$lib/components/frameleaf/ResultsView.svelte', async () => ({
  default: (await import('@test-data/frameleaf/SearchResults.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/ResultsAssetViewer.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/VideoMomentResults.svelte', async () => ({
  default: (await import('@test-data/mocks/VideoMomentResults.mock.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/SearchEntry.svelte', () => ({ default: () => {} }));
vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => await import('@test-data/mocks/UserPageLayoutActions.mock.svelte'),
);
const paletteCount = vi.hoisted(() => ({ load: undefined as undefined | (() => Promise<unknown>) }));
vi.mock('$lib/frameleaf/search-options', async (original) => {
  const real = await original<typeof import('$lib/frameleaf/search-options')>();
  return {
    ...real,
    loadPaletteCount: (...asked: Parameters<typeof real.loadPaletteCount>) =>
      paletteCount.load?.() ?? real.loadPaletteCount(...asked),
  };
});
vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));
const result = (ids: string[], nextCursor: string | null = null) =>
  ({
    albums: { items: [], count: 0, total: 0, facets: [] },
    assets: {
      items: ids.map((id) => assetFactory.build({ id })),
      count: ids.length,
      total: ids.length,
      facets: [],
      nextPage: null,
      nextCursor,
    },
  }) as SearchResponseDto;
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const setQuery = (terms: Parameters<typeof Route.search>[0]) => {
  state.url = new URL(Route.search(terms), 'http://localhost');
};
beforeEach(() => {
  vi.clearAllMocks();
  resetFilterEntityNameCache();
  flags.smartSearch = false;
  flags.askSearch = true;
  flags.assistant = false;
  state.url = new URL('http://localhost/search');
  vi.mocked(searchAssets).mockResolvedValue(result([]));
  moments.found = 0;
});

it('discards old metadata results/cursors after browser-history query replacement', async () => {
  const old = deferred<SearchResponseDto>();
  const current = deferred<SearchResponseDto>();
  vi.mocked(searchAssets).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  setQuery({ city: 'old' });
  render(SearchPage);
  await waitFor(() => expect(searchAssets).toHaveBeenCalledOnce());
  const signal = vi.mocked(searchAssets).mock.calls[0][1]?.signal;
  flushSync(() => setQuery({ city: 'new' }));
  await waitFor(() => expect(searchAssets).toHaveBeenCalledTimes(2));
  expect(signal?.aborted).toBe(true);
  old.resolve(result(['old'], 'obsolete'));
  await old.promise;
  expect(screen.queryByTestId('search-result')).toBeNull();
  current.resolve(result(['new']));
  await screen.findByText('new', { selector: '[data-testid="search-result"]' });
  expect(screen.getAllByTestId('search-result')).toHaveLength(1);
});

// FL-1906: the next page waits as one more row of the grid (rows in List view), never a spinner.
it('shows the next page on its way in the shape of the results above it', async () => {
  const pending = deferred<SearchResponseDto>();
  vi.mocked(searchAssets)
    .mockResolvedValueOnce(result(['first'], 'page-two'))
    .mockReturnValueOnce(pending.promise);
  setQuery({ city: 'Banff' });
  render(SearchPage);
  await screen.findByText('first', { selector: '[data-testid="search-result"]' });
  expect(screen.queryByTestId('frameleaf-grid-skeleton')).toBeNull();
  await fireEvent.click(screen.getByRole('button', { name: 'Load more results' }));
  expect(await screen.findByTestId('frameleaf-grid-skeleton')).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByTestId('frameleaf-list-skeleton')).toBeNull();
  const { layout } = librarySession;
  const { view } = librarySession.state;
  try {
    flushSync(() => {
      librarySession.setLayout('browse');
      librarySession.patchView({ view: 'list' });
    });
    expect(screen.getByTestId('frameleaf-list-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('frameleaf-grid-skeleton')).toBeNull();
  } finally {
    flushSync(() => {
      librarySession.patchView({ view });
      librarySession.setLayout(layout);
    });
  }
  pending.resolve(result(['second']));
  await screen.findByText('second', { selector: '[data-testid="search-result"]' });
  expect(screen.queryByTestId('frameleaf-list-skeleton')).toBeNull();
  expect(screen.queryByTestId('frameleaf-grid-skeleton')).toBeNull();
});

it('preserves structured cursor paging and the mounted result draft across an asset URL change', async () => {
  const pending = deferred<SearchResponseDto>();
  vi.mocked(searchAssets)
    .mockResolvedValueOnce(result(['first'], 'page-two'))
    .mockReturnValueOnce(pending.promise);
  const query = emptyDiscoveryQuery();
  query.filter = { city: { eq: 'Banff' } };
  state.url = new URL(discoveryUrl(query), 'http://localhost');
  const view = render(SearchPage);
  await screen.findByText('first', { selector: '[data-testid="search-result"]' });
  const draft = screen.getByRole('textbox', { name: 'Result draft' });
  await fireEvent.input(draft, { target: { value: 'unsaved' } });
  flushSync(() => {
    const next = new URL(state.url);
    next.pathname = '/search/photos/first';
    state.url = next;
  });
  expect(screen.getByRole('textbox', { name: 'Result draft' })).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe('unsaved');
  expect(searchAssets).toHaveBeenCalledOnce();
  await fireEvent.click(screen.getByRole('button', { name: 'Load more results' }));
  expect(searchAssets).toHaveBeenLastCalledWith(
    {
      metadataSearchDto: expect.objectContaining({
        filter: { city: { eq: 'Banff' }, trashedAt: { eq: null }, visibility: { eq: 'timeline' } },
        cursor: 'page-two',
      }),
    },
    { signal: expect.any(AbortSignal) },
  );
  expect(vi.mocked(searchAssets).mock.calls[1][0].metadataSearchDto).not.toHaveProperty('page');
  const signal = vi.mocked(searchAssets).mock.calls[1][1]?.signal;
  view.unmount();
  expect(signal?.aborted).toBe(true);
  pending.resolve(result(['late']));
  await pending.promise;
});

it('shares ownership when metadata is replaced by Ask and ignores the old error', async () => {
  const old = deferred<SearchResponseDto>();
  vi.mocked(searchAssets).mockReturnValueOnce(old.promise);
  flags.smartSearch = true;
  setQuery({ city: 'old' });
  render(SearchPage);
  await waitFor(() => expect(searchAssets).toHaveBeenCalledOnce());
  vi.mocked(askSearch).mockResolvedValue({
    query: 'new',
    plan: { filters: {}, mode: SearchAskMode.Metadata, normalizedQuery: 'new' },
    explanation: 'new explanation',
    warnings: [],
    results: result(['ask-result']),
  });
  flushSync(() => {
    state.url = new URL('http://localhost/search?ask=new');
  });
  await screen.findByText('ask-result');
  old.reject(new Error('obsolete'));
  await waitFor(() => expect(screen.getAllByTestId('search-result')).toHaveLength(1));
  expect(handleError).not.toHaveBeenCalled();
});

it('replaces a text request when its endpoint capability changes, without resetting unrelated metadata', async () => {
  const old = deferred<SearchResponseDto>();
  vi.mocked(searchAssets).mockReturnValueOnce(old.promise);
  setQuery({ query: 'tree' });
  render(SearchPage);
  await waitFor(() => expect(searchAssets).toHaveBeenCalledOnce());
  vi.mocked(searchSmart).mockResolvedValue(result(['smart']));
  flushSync(() => {
    flags.smartSearch = true;
  });
  await screen.findByText('smart');
  old.resolve(result(['old']));
  await old.promise;
  expect(screen.getAllByTestId('search-result')).toHaveLength(1);
  flushSync(() => setQuery({ city: 'Banff' }));
  await screen.findByText('frameleaf_library_empty_filtered_title');
  const count = vi.mocked(searchAssets).mock.calls.length;
  flushSync(() => {
    flags.smartSearch = false;
  });
  expect(searchAssets).toHaveBeenCalledTimes(count);
});

it('draws the palette-style chips on the results page and removes one condition at a time (SD-12)', async () => {
  const query = emptyDiscoveryQuery();
  query.text = 'IMG';
  query.filter = { city: { eq: 'Banff' }, isFavorite: { eq: true } };
  state.url = new URL(discoveryUrl(query), 'http://localhost');
  // FL-1412: the toolbar is there to arrange results, so this search has one.
  vi.mocked(searchAssets).mockResolvedValue(result(['match']));
  render(SearchPage);
  await waitFor(() => expect(document.querySelector('#search-chips')).not.toBeNull());
  const chips = document.querySelector('#search-chips')!;
  expect(chips).toHaveClass('frameleaf');
  // FL-1393: the search text is the page's title, so only the two conditions are chips.
  expect(chips.querySelectorAll('.search-chip')).toHaveLength(2);
  const remove = [...chips.querySelectorAll(':scope .search-chip button:not(.open)')];
  expect(remove).toHaveLength(2);
  // The chips sit in the Library's row with Clear all, above the Library's own toolbar (Filter with
  // its badge counting both conditions and not the text, FL-2114, Save search).
  expect(within(chips as HTMLElement).getByRole('button', { name: 'clear_all' })).toBeInTheDocument();
  expect(screen.getByTestId('frameleaf-results-toolbar')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^filter/ })).toHaveTextContent('2');
  expect(screen.getByRole('button', { name: 'frameleaf_search_save_search' })).toBeInTheDocument();
  // The filter chips in field order (city, isFavorite)
  await fireEvent.click(remove[0]);
  const url = new URL(navigation.goto.mock.calls.at(-1)![0] as string, 'http://localhost');
  const next = JSON.parse(url.searchParams.get('dq')!);
  expect(next.filter).toEqual({ isFavorite: { eq: true } });
  expect(next.text).toBe('IMG');
});

it('offers ways forward when nothing matches, and a retry (not "no matches") when loading fails', async () => {
  addMessages('dev', en);
  const query = emptyDiscoveryQuery();
  query.text = 'IMG';
  query.filter = { city: { eq: 'Banff' } };
  state.url = new URL(discoveryUrl(query), 'http://localhost');
  vi.mocked(searchAssets).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(result([]));
  render(SearchPage);

  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load these results');
  expect(screen.queryByText(en.frameleaf_library_empty_filtered_title)).toBeNull();
  expect(handleError).not.toHaveBeenCalled();

  await fireEvent.click(retry);
  // The Library's filtered empty state (owner 2026-11-05: a search is the Library narrowed by it).
  expect(await screen.findByText(en.frameleaf_library_empty_filtered_title)).toBeInTheDocument();
  // FL-1412 (M13): under filters the wider search leads, and clearing stays beside it.
  expect(screen.getByRole('button', { name: en.frameleaf_library_empty_filtered_clear })).not.toHaveClass('primary');
  expect(screen.getByRole('button', { name: 'Remove filters' })).toHaveClass('primary');
  await fireEvent.click(screen.getByRole('button', { name: 'Remove filters' }));
  const url = new URL(navigation.goto.mock.calls.at(-1)![0] as string, 'http://localhost');
  expect(JSON.parse(url.searchParams.get('dq')!)).toMatchObject({ text: 'IMG', filter: {} });
});

describe('a search by meaning the server cannot answer (FL-1403)', () => {
  const meaningSearch = (text: string) => {
    const query = emptyDiscoveryQuery();
    query.text = text;
    query.mode = 'smart';
    state.url = new URL(discoveryUrl(query), 'http://localhost');
  };

  it('matches by text and shows the empty state, never the library, while it is turned off', async () => {
    addMessages('dev', en);
    meaningSearch('zzzzqqq');
    render(SearchPage);

    expect(await screen.findByText(en.frameleaf_library_empty_filtered_title)).toBeInTheDocument();
    // FL-1412 (M13): the one empty-page pattern, and clearing is its one action.
    const empty = screen.getByTestId('frameleaf-empty-state');
    // FL-1870 (EXP-01): the line says what was searched; one word has no fewer words to try (FL-1457: nor
    // filters the page does not have).
    expect(empty).toHaveTextContent('Nothing has “zzzzqqq” in its file name, description or folder.');
    expect(empty).not.toHaveTextContent(en.frameleaf_search_empty_fewer_words);
    expect(empty).not.toHaveTextContent('clear the filters');
    // The notice above the results already says search by meaning is off; the empty state does not repeat it.
    expect(screen.queryByTestId('search-meaning-off')).toBeNull();
    expect(within(empty).getAllByRole('button')).toHaveLength(1);
    expect(within(empty).getByRole('button', { name: en.frameleaf_library_empty_filtered_clear })).toHaveClass(
      'primary',
    );
    expect(screen.queryByTestId('frameleaf-results-toolbar')).toBeNull();
    expect(screen.queryByTestId('library-status-bar')).toBeNull();
    expect(searchSmart).not.toHaveBeenCalled();
    expect(searchAssets).toHaveBeenCalledOnce();
    const sent = vi.mocked(searchAssets).mock.calls[0][0].metadataSearchDto;
    expect(sent).not.toHaveProperty('query');
    expect(sent.filter?.or).toContainEqual({ originalFileName: { like: 'zzzzqqq' } });
    expect(screen.getByTestId('search-by-text-notice')).toHaveTextContent(en.frameleaf_search_by_text_notice);
  });

  // FL-1870 (EXP-01): with search by meaning off, the search dialog searches all text. Its words travel in
  // the filter; the page still titles the search with them and says what found nothing.
  describe('an All text search from the search dialog', () => {
    const allTextSearch = (text: string) => {
      const query = emptyDiscoveryQuery();
      query.filter = {
        or: [
          { originalFileName: { like: text } },
          { description: { like: text } },
          { ocr: { matches: text } },
          { originalPath: { like: text } },
        ],
      };
      state.url = new URL(discoveryUrl(query), 'http://localhost');
    };

    it('is titled with its words and says what was searched when nothing matches', async () => {
      addMessages('dev', en);
      allTextSearch('beach');
      render(SearchPage);

      expect(await screen.findByRole('heading', { level: 1, name: 'Results for “beach”' })).toBeInTheDocument();
      const empty = await screen.findByTestId('frameleaf-empty-state');
      expect(empty).toHaveTextContent('Nothing has “beach” in its file name, description or folder.');
      expect(empty).not.toHaveTextContent(en.frameleaf_search_empty_fewer_words);
      expect(screen.getByTestId('search-meaning-off')).toHaveTextContent(en.frameleaf_search_meaning_off);
      // The four text conditions are the words, never an "Any of 4 filter groups" chip.
      expect(document.querySelector('#search-chips')).toHaveTextContent('All text: beach');
      expect(document.querySelector('#search-chips')).not.toHaveTextContent('filter groups');
    });

    it('clears back to the Library from Clear search', async () => {
      addMessages('dev', en);
      allTextSearch('beach');
      vi.mocked(searchAssets).mockResolvedValue(result(['named']));
      render(SearchPage);

      await fireEvent.click(await screen.findByRole('button', { name: en.frameleaf_search_results_clear }));
      expect(navigation.goto).toHaveBeenLastCalledWith(Route.photos());
    });

    it('does not say search by meaning is off while it is on', async () => {
      addMessages('dev', en);
      flags.smartSearch = true;
      allTextSearch('beach');
      render(SearchPage);

      await screen.findByTestId('frameleaf-empty-state');
      expect(screen.queryByTestId('search-meaning-off')).toBeNull();
    });
  });

  // FL-1457 (N4): the text fallback's words are a chip; removing it clears them.
  it('shows the fallback as an All text chip that clears the words', async () => {
    flags.smartSearch = false;
    meaningSearch('lake');
    vi.mocked(searchAssets).mockResolvedValue(result(['named']));
    render(SearchPage);

    const chip = await screen.findByText('All text: lake');
    // FL-2114: words alone are no filter
    expect(screen.queryByText('1 filter active')).toBeNull();
    expect(chip.closest('#search-chips')).not.toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove All text: lake' }));
    expect(navigation.goto).toHaveBeenLastCalledWith(Route.photos());
  });

  it('says nothing looks like the words when a search by meaning finds nothing (FL-2114)', async () => {
    addMessages('dev', en);
    flags.smartSearch = true;
    meaningSearch('zzzzqqq');
    vi.mocked(searchSmart).mockResolvedValue(result([]));
    render(SearchPage);

    const empty = await screen.findByTestId('frameleaf-empty-state');
    expect(empty).toHaveTextContent('Nothing in your library looks like “zzzzqqq”.');
    expect(empty).not.toHaveTextContent(en.frameleaf_search_empty_fewer_words);
    expect(screen.queryByText(en.frameleaf_search_results_best)).toBeNull();
    expect(searchAssets).not.toHaveBeenCalled();
  });

  it('shows no All text chip while search by meaning answers', async () => {
    flags.smartSearch = true;
    meaningSearch('lake');
    vi.mocked(searchSmart).mockResolvedValue(result(['ranked']));
    render(SearchPage);

    await screen.findByText('ranked');
    expect(screen.queryByText('All text: lake')).toBeNull();
  });

  it('matches by text and says so when the server refuses it', async () => {
    flags.smartSearch = true;
    meaningSearch('screenshot');
    vi.mocked(searchSmart).mockRejectedValueOnce(
      Object.assign(new Error('Smart search is not enabled'), { status: 400 }),
    );
    vi.mocked(searchAssets).mockResolvedValue(result(['named']));
    render(SearchPage);

    expect(await screen.findByText('named')).toBeInTheDocument();
    expect(searchSmart).toHaveBeenCalledOnce();
    expect(vi.mocked(searchAssets).mock.calls[0][0].metadataSearchDto).not.toHaveProperty('query');
    expect(screen.getByTestId('search-by-text-notice')).toBeInTheDocument();
    expect(handleError).not.toHaveBeenCalled();
  });

  it('says nothing extra while search by meaning answers', async () => {
    flags.smartSearch = true;
    meaningSearch('beach');
    vi.mocked(searchSmart).mockResolvedValue(result(['ranked']));
    render(SearchPage);

    expect(await screen.findByText('ranked')).toBeInTheDocument();
    expect(searchAssets).not.toHaveBeenCalled();
    expect(screen.queryByTestId('search-by-text-notice')).toBeNull();
  });
});

it('is never blank without Ask: it offers the search palette', () => {
  addMessages('dev', en);
  render(SearchPage);
  expect(screen.getByRole('button', { name: 'Search' })).toBeInTheDocument();
});

// ACCOUNT-P3: Search › "Include archived items" on the results page, as in the search palette.
describe('Include archived items', () => {
  const signIn = (includeArchived: boolean) => {
    authManager.setUser({ id: 'user-1' } as never);
    authManager.setPreferences({
      search: { includeArchived },
      privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } },
    } as never);
  };
  const lastRequest = () => vi.mocked(searchAssets).mock.calls.at(-1)![0].metadataSearchDto;
  afterEach(() => authManager.reset());

  it.each([
    [true, { in: ['timeline', 'archive'] }],
    [false, { eq: 'timeline' }],
  ])('with it %s, a search from the palette asks for %j', async (includeArchived, visibility) => {
    signIn(includeArchived);
    const query = emptyDiscoveryQuery();
    query.text = 'IMG';
    state.url = new URL(discoveryUrl(query), 'http://localhost');
    render(SearchPage);

    await waitFor(() => expect(searchAssets).toHaveBeenCalled());
    expect(lastRequest().filter?.visibility).toEqual(visibility);
  });

  it('keeps a visibility the search names itself, such as In archive', async () => {
    signIn(true);
    const query = emptyDiscoveryQuery();
    query.filter = { visibility: { eq: AssetVisibility.Archive } };
    state.url = new URL(discoveryUrl(query), 'http://localhost');
    render(SearchPage);

    await waitFor(() => expect(searchAssets).toHaveBeenCalled());
    expect(lastRequest().filter?.visibility).toEqual({ eq: 'archive' });
  });

  // A flat request cannot say "timeline or archive", and no visibility could match hidden live-photo halves.
  it.each([true, false])(
    'with it %s, a flat link (a Places card) still asks for the timeline',
    async (includeArchived) => {
      signIn(includeArchived);
      setQuery({ city: 'Banff' });
      render(SearchPage);

      await waitFor(() => expect(searchAssets).toHaveBeenCalled());
      expect(lastRequest().visibility).toBe('timeline');
    },
  );
});

it('shows results in the Library frame with its title, not a bar of its own with a back arrow (DISCOVERY-P5)', async () => {
  addMessages('dev', en);
  setQuery({ city: 'Banff' });
  vi.mocked(searchAssets).mockResolvedValue(result(['a']));
  render(SearchPage);

  expect(await screen.findByRole('heading', { level: 1, name: en.library })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: en.back })).toBeNull();
  expect(document.querySelector('.search-bar')).toBeNull();
});

// FL-1393 (UI review 11-10, B4): the page is titled with the search, and close matches come first.
describe('search results for words (FL-1393)', () => {
  const wordSearch = (text: string, filter = {}) => {
    const query = emptyDiscoveryQuery();
    query.text = text;
    query.mode = 'smart';
    query.filter = filter;
    state.url = new URL(discoveryUrl(query), 'http://localhost');
  };
  const ranked = (ids: string[], closeMatches?: number) => {
    const response = result(ids);
    return { ...response, assets: { ...response.assets, closeMatches } };
  };
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    flags.smartSearch = true;
  });

  it('titles the page with the search and drops its chip, keeping the other chips', async () => {
    wordSearch('lake', { city: { eq: 'Banff' } });
    vi.mocked(searchSmart).mockResolvedValue(ranked(['a']));
    render(SearchPage);

    expect(await screen.findByRole('heading', { level: 1, name: 'Results for “lake”' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: en.library })).toBeNull();
    // the chips' words load with the first search that has conditions (FL-2119)
    await waitFor(() => expect(document.querySelectorAll('#search-chips .search-chip')).toHaveLength(1));
    expect(document.querySelector('#search-chips')).not.toHaveTextContent('lake');
  });

  it('clears the words and keeps the filters; with nothing else it goes back to the whole Library', async () => {
    wordSearch('lake', { city: { eq: 'Banff' } });
    vi.mocked(searchSmart).mockResolvedValue(ranked(['a']));
    const view = render(SearchPage);

    await fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }));
    const url = new URL(navigation.goto.mock.calls.at(-1)![0] as string, 'http://localhost');
    expect(JSON.parse(url.searchParams.get('dq')!)).toMatchObject({ text: '', filter: { city: { eq: 'Banff' } } });
    view.unmount();

    wordSearch('lake');
    render(SearchPage);
    // No chips are left, so the chip row and its Clear all go too.
    await screen.findByRole('heading', { level: 1, name: 'Results for “lake”' });
    expect(document.querySelector('#search-chips')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(navigation.goto).toHaveBeenLastCalledWith(Route.photos());
  });

  it('titles an old-style link the same way', async () => {
    setQuery({ query: 'lake' });
    vi.mocked(searchSmart).mockResolvedValue(ranked(['a']));
    render(SearchPage);

    expect(await screen.findByRole('heading', { level: 1, name: 'Results for “lake”' })).toBeInTheDocument();
    expect(document.querySelector('#search-chips')).toBeNull();
  });

  it('puts close matches under Best matches and the rest under More results with their count', async () => {
    wordSearch('lake');
    vi.mocked(searchSmart).mockResolvedValue(ranked(['a', 'b', 'c', 'd', 'e'], 2));
    render(SearchPage);

    const [best, more] = await screen.findAllByTestId('search-section');
    expect(within(best).getByRole('heading', { level: 2 })).toHaveTextContent(/^Best matches\s*2$/);
    expect(
      within(best)
        .getAllByTestId('search-result')
        .map((item) => item.textContent),
    ).toEqual(['a', 'b']);
    expect(within(more).getByRole('heading', { level: 2 })).toHaveTextContent(/^More results\s*3 looser matches$/);
    expect(
      within(more)
        .getAllByTestId('search-result')
        .map((item) => item.textContent),
    ).toEqual(['c', 'd', 'e']);
  });

  it('shows one undivided grid when the server gives no count, as a text search does', async () => {
    wordSearch('lake');
    vi.mocked(searchSmart).mockResolvedValue(ranked(['a', 'b', 'c']));
    render(SearchPage);

    expect(await screen.findAllByTestId('search-result')).toHaveLength(3);
    expect(screen.queryByTestId('search-section')).toBeNull();
    expect(screen.queryByText('Best matches')).toBeNull();
  });

  it('shows no More results heading when everything is a close match', async () => {
    wordSearch('lake');
    vi.mocked(searchSmart).mockResolvedValue(ranked(['a', 'b', 'c'], 3));
    render(SearchPage);

    expect(await screen.findAllByTestId('search-result')).toHaveLength(3);
    expect(screen.queryByText('More results')).toBeNull();
    expect(screen.queryByText('Best matches')).toBeNull();
  });

  it('keeps one undivided grid when the search fell back to text', async () => {
    wordSearch('lake');
    vi.mocked(searchSmart).mockRejectedValueOnce(
      Object.assign(new Error('Smart search is not enabled'), { status: 400 }),
    );
    vi.mocked(searchAssets).mockResolvedValue(ranked(['a', 'b', 'c'], 1));
    render(SearchPage);

    expect(await screen.findAllByTestId('search-result')).toHaveLength(3);
    expect(screen.queryByTestId('search-section')).toBeNull();
  });
});

// FL-31: the Ask panel on the empty search page.
describe('Ask about your photos', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  const answer = (ids: string[]) => ({
    query: 'favorite videos since 2020',
    plan: { filters: {}, mode: SearchAskMode.Smart, normalizedQuery: 'favorite videos since 2020' },
    explanation: 'Favorite videos taken since 2020.',
    warnings: [],
    results: result(ids),
  });

  it('asks the real natural-language search from the field', async () => {
    flags.smartSearch = true;
    vi.mocked(askSearch).mockResolvedValue(answer(['asked']));
    render(SearchPage);

    const field = screen.getByRole('combobox', { name: 'Ask about your photos' });
    await fireEvent.input(field, { target: { value: 'favorite videos since 2020' } });
    await fireEvent.keyDown(field, { key: 'Enter' });

    expect(navigation.goto).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('ask=favorite+videos+since+2020') }),
      expect.anything(),
    );
    flushSync(() => {
      state.url = new URL('http://localhost/search?ask=favorite+videos+since+2020');
    });
    await screen.findByText('asked');
    expect(askSearch).toHaveBeenCalledWith(
      { askSearchDto: expect.objectContaining({ query: 'favorite videos since 2020', page: 1 }) },
      expect.anything(),
    );
    expect(screen.getByText('Favorite videos taken since 2020.')).toBeInTheDocument();
  });

  it('shows its own error with Try again instead of a toast', async () => {
    flags.smartSearch = true;
    vi.mocked(askSearch)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(answer(['second']));
    state.url = new URL('http://localhost/search?ask=beach');
    render(SearchPage);

    expect(await screen.findByRole('alert')).toHaveTextContent("Frameleaf couldn't answer that just now.");
    expect(handleError).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('second');
    expect(askSearch).toHaveBeenCalledTimes(2);
  });

  it('says Ask is turned off when the server setting is off', () => {
    flags.smartSearch = true;
    flags.askSearch = false;
    state.url = new URL('http://localhost/search?ask=beach');
    render(SearchPage);

    expect(screen.getByRole('status')).toHaveTextContent('Ask Search is turned off on this server.');
    expect(askSearch).not.toHaveBeenCalled();
  });

  it('is not offered without smart search', () => {
    render(SearchPage);
    expect(screen.queryByRole('combobox', { name: 'Ask about your photos' })).not.toBeInTheDocument();
  });
});

describe('Frameleaf Assistant on a rejected link', () => {
  afterEach(() => authManager.reset());

  it('keeps the warning and allows a round trip through Classic when smart search is off', async () => {
    addMessages('dev', en);
    flags.assistant = true;
    authManager.setUser({ id: 'user-1' } as never);
    authManager.setPreferences(preferencesFactory.build());
    state.url = new URL('http://localhost/search?dq=damaged');
    vi.mocked(updateMyPreferences).mockImplementation(async ({ userPreferencesUpdateDto }) =>
      preferencesFactory.build({ search: { classic: userPreferencesUpdateDto.search?.classic } }),
    );
    render(SearchPage);

    const warning = en.frameleaf_search_bridge_link_damaged;
    const assistant = { name: 'Frameleaf Assistant' };
    const classic = { name: en.frameleaf_assistant_classic };
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(screen.getByRole('radio', { ...assistant, checked: true })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('radio', classic));
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(screen.getByRole('radio', { ...classic, checked: true })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('radio', assistant));
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(screen.getByRole('radio', { ...assistant, checked: true })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: en.frameleaf_assistant_field })).toBeInTheDocument();
    await waitFor(() => expect(updateMyPreferences).toHaveBeenCalledTimes(2));
  });
});

// DISCOVERY-P5: the results scroll in the app frame's page area, so that is what is scrolled back.
it.each(['live', 'unmount', 'overlap'])('restores search scroll only for the current %s navigation', async (mode) => {
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(() => {});
  try {
    const view = render(SearchPage);
    const restore = navigation.afterNavigate.mock.calls.at(-1)![0];
    restore({ from: null });
    if (mode === 'unmount') {
      view.unmount();
    } else if (mode === 'overlap') {
      restore({ from: null });
    }
    await tick();
    await tick();
    expect(scroll).toHaveBeenCalledTimes(mode === 'unmount' ? 0 : 1);
  } finally {
    scroll.mockRestore();
  }
});

it.each(['hidden-person', 'hidden-pet', 'person', 'tag'])(
  'uses one safe name lookup for a legacy %s chip and archive',
  async (kind) => {
    addMessages('dev', en);
    const id = 'entity';
    let expected: string;
    let lookup: typeof getPerson | typeof getPet | typeof getTagById;
    if (kind === 'hidden-person' || kind === 'person') {
      vi.mocked(getPerson).mockResolvedValue(
        personFactory.build({ id, name: 'Identity', isHidden: kind === 'hidden-person' }),
      );
      setQuery({ personIds: [id] });
      expected = kind === 'hidden-person' ? en.no_name : 'Identity';
      lookup = getPerson;
    } else if (kind === 'hidden-pet') {
      vi.mocked(getPet).mockResolvedValue({ id, name: 'Identity', isHidden: true } as Awaited<
        ReturnType<typeof getPet>
      >);
      setQuery({ petIds: [id] });
      expected = en.frameleaf_pets_unnamed;
      lookup = getPet;
    } else {
      vi.mocked(getTagById).mockResolvedValue({ id, value: 'Trips/Rockies' } as Awaited<ReturnType<typeof getTagById>>);
      setQuery({ tagIds: [id] });
      expected = 'Trips/Rockies';
      lookup = getTagById;
    }
    render(SearchPage);
    const chips = document.querySelector('#search-chips')!;
    await waitFor(() => expect(chips).toHaveTextContent(expected));
    if (kind.startsWith('hidden')) {
      expect(chips).not.toHaveTextContent('Identity');
    }
    expect(lookup).toHaveBeenCalledTimes(1);
  },
);

it('keeps a legacy tag chip readable when one tag lookup is denied', async () => {
  addMessages('dev', en);
  vi.mocked(getTagById)
    .mockReset()
    .mockImplementation(({ id }) =>
      id === 'visible'
        ? Promise.resolve({ id, value: 'Trips/Rockies' } as Awaited<ReturnType<typeof getTagById>>)
        : Promise.reject(new Error('Forbidden')),
    );
  setQuery({ tagIds: ['visible', 'denied'] });
  render(SearchPage);
  const chips = document.querySelector('#search-chips')!;
  await waitFor(() => expect(chips).toHaveTextContent(`${en.tags}: Trips/Rockies, ${en.tags}`));
  expect(getTagById).toHaveBeenCalledTimes(2);
  expect(handleError).not.toHaveBeenCalled();
});

// FL-1457 (prototype EmptyState.jsx "Search, no matches"): the empty line names only what the page has.
it('asks for fewer words or clearing the filters when a word search has filters', async () => {
  addMessages('dev', en);
  const query = emptyDiscoveryQuery();
  query.text = 'lake';
  query.filter = { city: { eq: 'Banff' } };
  state.url = new URL(discoveryUrl(query), 'http://localhost');
  render(SearchPage);

  await waitFor(() =>
    expect(screen.getByTestId('frameleaf-empty-state')).toHaveTextContent(
      en.frameleaf_search_empty_fewer_words_or_filters,
    ),
  );
});

it('keeps the Library’s words for a search of filters alone', async () => {
  addMessages('dev', en);
  setQuery({ city: 'Banff' });
  render(SearchPage);

  expect(await screen.findByTestId('frameleaf-empty-state')).toHaveTextContent(
    en.frameleaf_library_empty_filtered_message,
  );
});

// FL-1391 B1 on the search page (FL-1457): with room, the layout tabs sit in the results toolbar, not on a row.
describe('the layout tabs on the search page (FL-1457)', () => {
  const widthOf = (width: number) =>
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('search-page') ? width : 0;
    });
  afterEach(() => vi.restoreAllMocks());

  it('puts them in the toolbar when the results area is 960px or wider', async () => {
    addMessages('dev', en);
    widthOf(1200);
    setQuery({ city: 'Banff' });
    vi.mocked(searchAssets).mockResolvedValue(result(['a']));
    render(SearchPage);

    await screen.findByText('a');
    const tabs = screen.getByTestId('frameleaf-layout-switch');
    expect(screen.getByTestId('frameleaf-results-toolbar')).toContainElement(tabs);
    expect(document.querySelector('.search-layouts')).toBeNull();
    expect(screen.queryByText(en.frameleaf_library_layout_browse_hint)).toBeNull();
  });

  it('keeps them on their own row, with the hint, when it is narrower', async () => {
    addMessages('dev', en);
    widthOf(700);
    setQuery({ city: 'Banff' });
    vi.mocked(searchAssets).mockResolvedValue(result(['a']));
    render(SearchPage);

    await screen.findByText('a');
    const tabs = screen.getByTestId('frameleaf-layout-switch');
    expect(screen.getByTestId('frameleaf-results-toolbar')).not.toContainElement(tabs);
    expect(tabs.closest('.search-layouts')).not.toBeNull();
  });
});

// FL-1457 (N2): a search that found moments in videos and no photo keeps the strip, with one quiet line under it.
it('points at the videos above instead of the empty page when only moments matched', async () => {
  addMessages('dev', en);
  moments.found = 1;
  setQuery({ query: 'campfire song' });
  render(SearchPage);

  expect(await screen.findByText('No photos match “campfire song”. The video above mentions it.')).toBeInTheDocument();
  expect(screen.queryByTestId('frameleaf-empty-state')).toBeNull();
});

// FL-1457: photos answered with nothing while moments in videos are still asked: the page waits before it calls the
// search empty, and says so once the moments answer with none.
it('waits for the moments before showing the empty page', async () => {
  addMessages('dev', en);
  moments.found = undefined;
  setQuery({ query: 'campfire song' });
  render(SearchPage);

  await vi.waitFor(() => expect(searchAssets).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByTestId('frameleaf-empty-state')).toBeNull();

  moments.found = 0;
  expect(await screen.findByTestId('frameleaf-empty-state')).toBeInTheDocument();
});

describe('2.0 looking in one place (FL-2484)', () => {
  beforeEach(() => {
    flags.smartSearch = true;
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    vi.mocked(searchEverywhere).mockResolvedValue({
      total: 0,
      capped: false,
      kinds: [],
      items: [],
      nextCursor: null,
    } as never);
    moments.found = 2;
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [SearchMatchKind.Text, false],
    [SearchMatchKind.Shows, true],
    ['all' as const, true],
  ])('looking in %s shows moments in videos: %s', async (foundIn, shown) => {
    const query = { ...emptyDiscoveryQuery(), text: 'lake', mode: 'smart' as const, foundIn };
    state.url = new URL(discoveryUrl(query), 'http://localhost');
    render(SearchPage);
    await waitFor(() => expect(searchEverywhere).toHaveBeenCalled());
    await tick();
    expect(!!screen.queryByTestId('video-moments')).toBe(shown);
  });
});

describe('2.0 counting a search by filters alone (FL-2499)', () => {
  beforeEach(async () => {
    addMessages('dev', en);
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    await look.loadShell();
    paletteCount.load = () => Promise.resolve({ total: 40, capped: false });
  });
  afterEach(() => {
    paletteCount.load = undefined;
    vi.restoreAllMocks();
  });

  it('takes what was moved to Trash off the number, and only what the results held', async () => {
    vi.mocked(searchAssets).mockResolvedValue(result(['a', 'b', 'c'], 'next'));
    const query = { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } };
    state.url = new URL(discoveryUrl(query), 'http://localhost');
    render(SearchPage);
    await waitFor(() => expect(screen.getByTestId('search-count')).toHaveTextContent('40'));
    await fireEvent.click(screen.getByRole('button', { name: 'Trash the first result' }));
    await waitFor(() => expect(screen.getByTestId('search-count')).toHaveTextContent('39'));
  });

  it('says how many are loaded when the number cannot be had', async () => {
    vi.mocked(searchAssets).mockResolvedValue(result(['a', 'b', 'c'], 'next'));
    paletteCount.load = () => Promise.reject(new Error('offline'));
    const query = { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } };
    state.url = new URL(discoveryUrl(query), 'http://localhost');
    render(SearchPage);
    await waitFor(() => expect(screen.getByTestId('search-count')).toHaveTextContent('3+'));
  });

  it('asks for the number again when something left the results before it arrived', async () => {
    vi.mocked(searchAssets).mockResolvedValue(result(['a', 'b', 'c'], 'next'));
    let first!: (count: { total: number; capped: boolean }) => void;
    paletteCount.load = vi
      .fn()
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockResolvedValue({ total: 39, capped: false });
    const query = { ...emptyDiscoveryQuery(), filter: { isFavorite: { eq: true } } };
    state.url = new URL(discoveryUrl(query), 'http://localhost');
    render(SearchPage);
    await fireEvent.click(await screen.findByRole('button', { name: 'Trash the first result' }));
    first({ total: 40, capped: false });
    await waitFor(() => expect(screen.getByTestId('search-count')).toHaveTextContent('39'));
    expect(screen.getByTestId('search-count')).not.toHaveTextContent('40');
  });

  it.each([true, false])(
    'does not auto-open the search dropdown when landing on /search in Classic mode (isV2=%s)',
    async (isV2) => {
      const opened = vi.fn();
      addEventListener('frameleaf:search-shortcut', opened);
      const lookSpy = vi.spyOn(look, 'isV2', 'get').mockReturnValue(isV2);
      let rendered: ReturnType<typeof render> | undefined;
      try {
        flags.assistant = true;
        flags.smartSearch = false;
        authManager.setUser({ id: 'user-1' } as never);
        authManager.setPreferences(preferencesFactory.build({ search: { classic: true } }));
        state.url = new URL('http://localhost/search');
        rendered = render(SearchPage);
        await tick();
        await Promise.resolve();
        expect(opened).not.toHaveBeenCalled();
        expect(screen.getByRole('radio', { name: en.frameleaf_assistant_classic, checked: true })).toBeInTheDocument();
      } finally {
        rendered?.unmount();
        lookSpy.mockRestore();
        removeEventListener('frameleaf:search-shortcut', opened);
        authManager.reset();
      }
    },
  );
});
