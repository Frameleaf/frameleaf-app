import { LibraryViewScope, AssetTypeEnum, SearchFacetField, type AssetResponseDto } from '@frameleaf/sdk';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery, type DiscoveryQuery } from '$lib/components/discovery/query';
import { buildCommandIndex } from '$lib/frameleaf/command-palette';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { FILTER_APPLY_EVENT } from '$lib/frameleaf/search-shortcuts';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { searchStore } from '$lib/stores/search.svelte';
import { renderWithTooltips } from '$tests/helpers';
import SearchPalette from './SearchPalette.svelte';

const navigationHooks = vi.hoisted(() => ({ before: [] as ((navigation: unknown) => void)[] }));
vi.mock('$app/navigation', () => ({
  goto: vi.fn(() => Promise.resolve()),
  beforeNavigate: (callback: (navigation: unknown) => void) => {
    navigationHooks.before.push(callback);
  },
}));
const features = vi.hoisted(() => ({ value: { smartSearch: true, search: true, ocr: true } }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: features }));

const JAMIE = '00000000-0000-4000-8000-000000000001';
const UNNAMED = '00000000-0000-4000-8000-000000000003';
const ALBUM = '00000000-0000-4000-8000-000000000020';

const person = (id: string, name: string) =>
  ({
    id,
    name,
    thumbnailPath: '/thumb',
    updatedAt: '2026-01-01T00:00:00.000Z',
    isHidden: false,
    assetCount: 1,
    lastSeenAt: null,
  }) as never;

const asset = (id: string, name: string) =>
  ({
    id,
    originalFileName: name,
    type: AssetTypeEnum.Image,
    thumbhash: null,
    localDateTime: '2026-08-12T10:00:00.000Z',
    exifInfo: { city: 'Banff' },
  }) as unknown as AssetResponseDto;

const statisticsDto = (value: unknown) => JSON.stringify(value);

const deferredPeople = () => {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

const searchResponse = (items: AssetResponseDto[]) => ({
  albums: { total: 0, count: 0, items: [], facets: [] },
  assets: { total: items.length, count: items.length, items, facets: [], nextPage: null, nextCursor: null },
});

describe('SearchPalette', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
    Element.prototype.scrollIntoView ??= () => {};
    // The Advanced view's pickers position their lists against the visual viewport
    vi.stubGlobal('visualViewport', null);
  });

  beforeEach(() => {
    vi.resetAllMocks();
    features.value = { smartSearch: true, search: true, ocr: true };
    vi.mocked(goto).mockResolvedValue();
    searchStore.recentSearches = [];
    localStorage.clear();
    sdkMock.getAllPeople.mockResolvedValue({
      people: [person(JAMIE, 'Jamie'), person(UNNAMED, '')],
      total: 2,
      hidden: 0,
      hasNextPage: false,
    });
    sdkMock.getAllPets.mockResolvedValue([]);
    sdkMock.getAllTags.mockResolvedValue([]);
    sdkMock.getVisitedLandmarks.mockResolvedValue([]);
    railSession.reset();
    sdkMock.getAlbumRail.mockResolvedValue({ albums: [{ id: ALBUM, albumName: 'Summer trip' }] } as never);
    sdkMock.getSearchSuggestions.mockImplementation(({ $type }) =>
      Promise.resolve($type === 'city' ? ['Banff'] : $type === 'camera-make' ? ['Sony'] : []),
    );
    sdkMock.searchFacets.mockResolvedValue({
      total: 42,
      facets: [
        { fieldName: SearchFacetField.People, counts: [{ value: JAMIE, label: 'Jamie', count: 12 }] },
        { fieldName: SearchFacetField.City, counts: [{ value: 'Banff', count: 30 }] },
        {
          fieldName: SearchFacetField.Type,
          counts: [
            { value: 'IMAGE', count: 40 },
            { value: 'VIDEO', count: 2 },
          ],
        },
      ],
    });
    sdkMock.searchHistogram.mockResolvedValue({
      granularity: 'month' as never,
      total: 42,
      buckets: [
        { date: '2026-06-01', count: 10 },
        { date: '2026-08-01', count: 32 },
      ],
    });
    sdkMock.searchAssetStatistics.mockResolvedValue({ total: 42 });
    sdkMock.searchLibraryItems.mockResolvedValue({ count: 0, countCapped: false, items: [], nextCursor: null });
    sdkMock.searchSmartStatistics.mockResolvedValue({ total: 1000, capped: true });
    sdkMock.searchAssets.mockResolvedValue(searchResponse([asset('a1', 'IMG_0001.jpg')]) as never);
    sdkMock.searchSmart.mockResolvedValue(searchResponse([asset('a2', 'IMG_0002.jpg')]) as never);
    sdkMock.getMyPreferences.mockResolvedValue({ savedSearches: [], revision: 'r1' } as never);
    sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto }) =>
      Promise.resolve({ savedSearches: userPreferencesUpdateDto.savedSearches, revision: 'r2' } as never),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = (query: DiscoveryQuery = emptyDiscoveryQuery(), props: Record<string, unknown> = {}) => {
    const onClose = vi.fn();
    const onOpenPalette = vi.fn();
    renderWithTooltips(SearchPalette, { query, onClose, onOpenPalette, ...props });
    return { onClose, onOpenPalette, input: screen.getByRole('combobox', { name: 'Search query' }) };
  };

  const type = (input: HTMLElement, value: string) => fireEvent.input(input, { target: { value } });

  it('replaces settled Filename answers with neutral spoken guidance and submits the literal query', async () => {
    sdkMock.getSpeechCapabilities.mockResolvedValue({ version: 1 } as never);
    sdkMock.searchAssetStatistics.mockResolvedValue({ total: 2 });
    sdkMock.searchFacets.mockResolvedValue({
      total: 2,
      facets: [{ fieldName: SearchFacetField.Type, counts: [{ value: 'IMAGE', count: 2 }] }],
    });
    const { input } = setup({ ...emptyDiscoveryQuery(), mode: 'text', text: 'IMG', filter: { city: { eq: 'Banff' } } });
    await screen.findAllByText('2 matches');
    await screen.findByRole('option', { name: 'IMG_0001.jpg' });
    expect(screen.getByRole('complementary', { name: 'Refine' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Search mode: Filename' }));
    await fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Spoken words' }));
    await type(input, '"ask not"');
    expect((await screen.findAllByText('Open full results to search spoken words.')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Searching…')).not.toBeInTheDocument();
    expect(screen.queryAllByText('2 matches')).toHaveLength(0);
    expect(screen.queryByRole('complementary', { name: 'Refine' })).not.toBeInTheDocument();
    expect(screen.queryByRole('listbox', { name: 'Search results' })).not.toBeInTheDocument();
    expect(screen.queryByText(/No matches/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save search' })).toBeDisabled();
    expect(input).toHaveAttribute('aria-expanded', 'false');
    for (const scope of screen.getAllByRole('radio')) {
      expect(scope.textContent).not.toMatch(/2|…/);
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Show results' }));
    const url = new URL(String(vi.mocked(goto).mock.calls[0][0]), 'http://localhost');
    expect(JSON.parse(url.searchParams.get('dq')!)).toMatchObject({
      mode: 'speech',
      text: '"ask not"',
      filter: { city: { eq: 'Banff' } },
    });
    expect(sdkMock.searchSpokenWords).not.toHaveBeenCalled();
  });

  it('starts Pro in mixed All text even when semantic models are available', () => {
    setup({ ...emptyDiscoveryQuery(), filter: { libraryScope: LibraryViewScope.Design } });
    expect(screen.getByRole('button', { name: 'Search mode: All text' })).toBeInTheDocument();
  });

  describe('what the server can answer', () => {
    const TEXT_EXAMPLE = 'Welcome';
    const TEXT_MODE = 'Text in photos';
    const TEXT_OPERATOR = 'text:"lake agnes"';
    const tryRows = () => screen.getAllByRole('option').map((row) => row.textContent?.replaceAll(/\s+/g, ' ').trim());
    const openModes = async () => {
      await fireEvent.click(screen.getByRole('button', { name: /^Search mode:/ }));
      return screen.getAllByRole('menuitemradio').map((item) => item.textContent?.trim());
    };

    it('offers the text-in-photos example, mode and operator when text recognition is on', async () => {
      const { input } = setup();
      expect(screen.getByText('Try a search')).toBeInTheDocument();
      expect(tryRows()).toContain(`${TEXT_EXAMPLE} ${TEXT_MODE}`);
      expect(await openModes()).toContain(TEXT_MODE);
      await fireEvent.click(screen.getByRole('button', { name: 'Search syntax' }));
      expect(screen.getByText(TEXT_OPERATOR)).toBeInTheDocument();
      await type(input, 'te');
      expect(screen.getByRole('option', { name: /text:/ })).toBeInTheDocument();
    });

    it('offers nothing that searches the text in photos when text recognition is off', async () => {
      features.value.ocr = false;
      const { input } = setup();

      // The smart examples stay; the one that could find nothing is not offered.
      expect(tryRows()).toEqual(['Birthday cake with candles Smart search', 'Snow in the mountains Smart search']);
      const modes = await openModes();
      expect(modes).not.toContain(TEXT_MODE);
      expect(modes).toEqual(['Smart search', 'All text', 'Filename', 'Description', 'Full path']);
      await fireEvent.click(screen.getByRole('button', { name: 'Search syntax' }));
      expect(screen.queryByText(TEXT_OPERATOR)).toBeNull();
      expect(screen.getByText('file:IMG_')).toBeInTheDocument();
      await type(input, 'te');
      expect(screen.queryByRole('option', { name: /text:/ })).toBeNull();
    });

    it('offers no example, and no heading for them, when neither smart search nor text recognition is on', () => {
      features.value.smartSearch = false;
      features.value.ocr = false;
      setup();
      // No heading over an empty list.
      expect(screen.queryByText('Try a search')).toBeNull();
      expect(screen.queryAllByRole('option')).toEqual([]);
    });

    // FL-1870 (EXP-01, FL-1403): without smart search a fresh search matches all text, never file names
    // alone, and the dialog says what typing searches and that search by meaning is off.
    it('starts a fresh search in All text and says so when smart search is off', () => {
      features.value.smartSearch = false;
      const { input } = setup();
      expect(screen.getByRole('button', { name: 'Search mode: All text' })).toBeInTheDocument();
      expect(input).toHaveAttribute('placeholder', 'Search your library');
      expect(
        screen.getByText(
          'Type a word to search file names, descriptions and folder names, or start from a place or a date.',
        ),
      ).toBeInTheDocument();
      expect(screen.getByText('Finding photos by what is in them is off.')).toBeInTheDocument();
    });

    it('says nothing about smart search being off while it is on', () => {
      setup();
      expect(screen.getByRole('button', { name: 'Search mode: Smart search' })).toBeInTheDocument();
      expect(screen.queryByText('Finding photos by what is in them is off.')).toBeNull();
    });
  });

  it('submits a toolbar filter to the mounted album without navigating away (FL-40)', async () => {
    const query = { ...emptyDiscoveryQuery(), filter: { albumIds: { any: [ALBUM] } } };
    const apply = vi.fn((event: Event) => event.preventDefault());
    addEventListener(FILTER_APPLY_EVENT, apply);
    try {
      const { input, onClose } = setup(query, { section: 'all' });
      await fireEvent.keyDown(input, { key: 'Enter' });
      expect(apply).toHaveBeenCalledOnce();
      expect((apply.mock.calls[0][0] as CustomEvent<DiscoveryQuery>).detail.filter.albumIds).toEqual({
        any: [ALBUM],
      });
      expect(goto).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      removeEventListener(FILTER_APPLY_EVENT, apply);
    }
  });

  it('shows no Places heading over an empty list when the library has no places', async () => {
    sdkMock.searchFacets.mockResolvedValue({
      total: 42,
      facets: [{ fieldName: SearchFacetField.City, counts: [] }],
    });
    setup();
    await waitFor(() => expect(sdkMock.searchFacets).toHaveBeenCalled());
    await screen.findAllByText('42 matches');
    expect(screen.queryByRole('heading', { name: 'Places' })).toBeNull();
  });

  it('says the search failed and retries, instead of reporting no matches', async () => {
    sdkMock.searchSmartStatistics.mockRejectedValue(new Error('offline'));
    sdkMock.searchSmart.mockRejectedValue(new Error('offline'));
    const { input } = setup();
    await type(input, 'sunset');

    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getAllByText('Couldn’t search just now').length).toBeGreaterThan(0);
    expect(screen.queryByText(/No matches/)).toBeNull();

    sdkMock.searchSmartStatistics.mockResolvedValue({ total: 1, capped: false });
    sdkMock.searchSmart.mockResolvedValue(searchResponse([asset('a2', 'IMG_0002.jpg')]) as never);
    await fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: 'IMG_0002.jpg' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());
  });

  it('treats a refine facet as a toggle: a second click takes its chip away', async () => {
    const { input } = setup();
    await type(input, 'sunset');
    const facet = await screen.findByRole('button', { name: /Banff/, pressed: false });

    await fireEvent.click(facet);
    expect(await screen.findByRole('button', { name: /^Remove .*Banff/ })).toBeInTheDocument();
    await fireEvent.click(await screen.findByRole('button', { name: /Banff/, pressed: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Remove .*Banff/ })).toBeNull());
  });

  it('turns a completed operator into a removable chip and searches with the structured filter', async () => {
    const { input } = setup();
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await waitFor(() => expect(sdkMock.searchFacets).toHaveBeenCalled());

    await type(input, 'person:Jamie ');
    expect(await screen.findByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
    expect(input).toHaveValue('');

    await waitFor(() =>
      expect(sdkMock.searchAssets).toHaveBeenCalledWith(
        {
          metadataSearchDto: expect.objectContaining({
            filter: expect.objectContaining({ personIds: { all: [JAMIE] } }),
            size: 12,
          }),
        },
        expect.anything(),
      ),
    );
    expect(await screen.findByRole('option', { name: 'IMG_0001.jpg' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Remove Jamie' }));
    expect(screen.queryByRole('button', { name: 'Remove Jamie' })).not.toBeInTheDocument();
  });

  it('suggests named people with counts and completes the first suggestion with Tab', async () => {
    const { input } = setup();
    await waitFor(() => expect(sdkMock.searchFacets).toHaveBeenCalledTimes(2));
    await type(input, 'person:');
    const list = screen.getByRole('listbox', { name: 'Search results' });
    const option = await within(list).findByRole('option', { name: /Jamie/ });
    expect(option).toHaveTextContent('12');
    // Unnamed people have no name to type
    expect(
      within(list)
        .getAllByRole('option')
        .filter((item) => item.textContent?.includes('person:')),
    ).toHaveLength(1);

    await fireEvent.keyDown(input, { key: 'Tab' });
    expect(await screen.findByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
  });

  it('shows scope counts for the collection and the entire library, capped for smart search', async () => {
    const query: DiscoveryQuery = { ...emptyDiscoveryQuery(), filter: { albumIds: { any: [ALBUM] } } };
    const { input } = setup(query);
    const scopes = screen.getByRole('radiogroup', { name: 'Search scope' });
    expect(await within(scopes).findByRole('radio', { name: /Summer trip/ })).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(within(scopes).getByRole('radio', { name: /Summer trip/ })).toHaveTextContent('42'));

    await type(input, 'dogs');
    await waitFor(() =>
      expect(within(scopes).getByRole('radio', { name: /Entire library/ })).toHaveTextContent('1,000+'),
    );
    const libraryCall = sdkMock.searchSmartStatistics.mock.calls.find(
      ([{ smartSearchDto }]) => !smartSearchDto.filter?.albumIds,
    );
    expect(libraryCall?.[0].smartSearchDto.query).toBe('dogs');

    await fireEvent.click(within(scopes).getByRole('radio', { name: /Entire library/ }));
    expect(within(scopes).getByRole('radio', { name: /Entire library/ })).toHaveAttribute('aria-checked', 'true');
  });

  it('narrows to a histogram bar by adding after/before chips', async () => {
    setup();
    const bar = await screen.findByRole('button', { name: /Aug 2026, 32 matches/ });
    await fireEvent.click(bar);
    expect(await screen.findByRole('button', { name: 'Remove After 2026-07-31' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Before 2026-09-01' })).toBeInTheDocument();
    // The empty month between the buckets reads as a gap
    expect(screen.getByRole('button', { name: /Jul 2026, 0 matches/ })).toBeDisabled();
  });

  it('replaces a typed chip when the Advanced view picks the same field, and remembers the view', async () => {
    const { input } = setup();
    await type(input, 'type:video ');
    expect(await screen.findByRole('button', { name: 'Remove Videos' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Advanced filters' }));
    expect(localStorage.getItem('frameleaf.search.advanced')).toBe('1');
    const panel = screen.getByRole('complementary', { name: 'Library filters' });
    await fireEvent.click(within(panel).getByRole('button', { name: /^Photos/ }));

    expect(screen.queryByRole('button', { name: 'Remove Videos' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(sdkMock.searchAssetStatistics).toHaveBeenLastCalledWith(
        {
          statisticsSearchDto: expect.objectContaining({ filter: expect.objectContaining({ type: { eq: 'IMAGE' } }) }),
        },
        expect.anything(),
      ),
    );
  });

  it('offers an album or a pet by name, and not settings that only share its letters (FL-2114)', async () => {
    sdkMock.getAllPets.mockResolvedValue([{ id: 'pet-1', name: 'Max' }] as never);
    const onCommand = vi.fn();
    const commandIndex = buildCommandIndex({
      settings: [{ id: 'theme', title: 'Set up my theme rules', href: '/user-settings' }],
    });
    const { input } = setup(emptyDiscoveryQuery(), { commandIndex, onCommand });

    await type(input, 'summer');
    expect(await screen.findByRole('option', { name: /Summer trip/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Set up my theme rules/ })).toBeNull();
    await type(input, 'album');
    await waitFor(() => expect(screen.queryByRole('option', { name: /Summer trip/ })).toBeNull());

    await type(input, 'max');
    await fireEvent.click(await screen.findByRole('option', { name: /Max/ }));
    expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({ href: '/pets/pet-1' }));
  });

  it('offers no results to show until something is asked for (FL-2114)', async () => {
    const { input, onClose } = setup();
    await waitFor(() => expect(sdkMock.searchAssetStatistics).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Show / })).toBeNull();
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(goto).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await type(input, 'beach');
    expect(await screen.findByRole('button', { name: /^Show / })).toBeInTheDocument();
  });

  it('still applies after the last filter of a search is taken off (FL-2114)', async () => {
    const { input, onClose } = setup({ ...emptyDiscoveryQuery(), filter: { city: { eq: 'Banff' } } });
    await fireEvent.click(await screen.findByRole('button', { name: 'Remove Banff' }));
    expect(await screen.findByRole('button', { name: /^Show / })).toBeInTheDocument();
    await fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(goto).toHaveBeenCalledWith('/search');
    expect(onClose).toHaveBeenCalled();
  });

  // FL-2282: "campfire -lake" sent "-lake" to smart search, which widened the results instead
  it('leaves an excluded word out of smart search instead of searching for it', async () => {
    const { input } = setup({ ...emptyDiscoveryQuery(), mode: 'smart' });
    await type(input, 'campfire -lake');
    await waitFor(() =>
      expect(sdkMock.searchSmart).toHaveBeenCalledWith(
        {
          smartSearchDto: expect.objectContaining({
            query: 'campfire',
            filter: expect.objectContaining({ description: { notLike: 'lake' }, originalPath: { notLike: 'lake' } }),
          }),
        },
        expect.anything(),
      ),
    );
    expect(screen.queryByText(/not lake/)).not.toBeInTheDocument();
  });

  // FL-2330: a phone has no Esc key, and its Back must not take the page away with the palette
  it('closes on Back without leaving the page, and from its own Cancel button', async () => {
    const { onClose } = setup();
    const cancel = vi.fn();
    navigationHooks.before.at(-1)!({ type: 'popstate', cancel });
    expect(cancel).toHaveBeenCalledOnce();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());

    const link = vi.fn();
    navigationHooks.before.at(-1)!({ type: 'goto', cancel: link });
    expect(link).not.toHaveBeenCalled();
  });

  it('offers Cancel in the header (shown on touch screens and phones)', async () => {
    const { onClose } = setup();
    await fireEvent.click(screen.getByTestId('search-palette-cancel'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('hands a leading ">" to the command palette', async () => {
    const { input, onOpenPalette } = setup();
    await type(input, '>theme');
    expect(onOpenPalette).toHaveBeenCalledWith('>theme');
  });

  it('shows all results on Enter and remembers the search with its chips', async () => {
    const { input, onClose } = setup();
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    // let the mocked vocabulary settle (its shared suggestion requests resolve a few ticks later)
    await new Promise((resolve) => setTimeout(resolve, 0));
    await type(input, 'person:Jamie ');
    await type(input, 'beach');
    await fireEvent.keyDown(input, { key: 'Enter' });

    expect(goto).toHaveBeenCalledTimes(1);
    const url = new URL(vi.mocked(goto).mock.calls[0][0] as string, 'http://localhost');
    expect(url.pathname).toBe('/search');
    const query = JSON.parse(url.searchParams.get('dq')!) as DiscoveryQuery;
    expect(query).toMatchObject({ mode: 'smart', text: 'beach', filter: { personIds: { all: [JAMIE] } } });
    // Recents keep the compiled query (ids, not names)
    expect(searchStore.recentSearches[0].query).toMatchObject({
      mode: 'smart',
      text: 'beach',
      filter: { personIds: { all: [JAMIE] } },
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('drops every count and asks again when the session is locked', async () => {
    setup();
    await waitFor(() => expect(sdkMock.searchAssetStatistics).toHaveBeenCalled());
    const before = sdkMock.getAllPeople.mock.calls.length;
    sdkMock.searchAssetStatistics.mockResolvedValue({ total: 7 });
    eventManager.emit('SessionLocked');
    await waitFor(() => expect(sdkMock.getAllPeople.mock.calls.length).toBeGreaterThan(before));
    const scopes = screen.getByRole('radiogroup', { name: 'Search scope' });
    await waitFor(() => expect(within(scopes).getByRole('radio', { name: /Library/ })).toHaveTextContent('7'));
  });

  it('never lets a late count for an older search overwrite the newer one (FL-31)', async () => {
    let answerOld!: (value: { total: number; capped: boolean }) => void;
    sdkMock.searchSmartStatistics.mockImplementation(({ smartSearchDto }) =>
      smartSearchDto.query === 'dogs'
        ? (new Promise((resolve) => (answerOld = resolve)) as never)
        : (Promise.resolve({ total: 3, capped: false }) as never),
    );
    const { input } = setup();
    await type(input, 'dogs');
    await waitFor(() =>
      expect(sdkMock.searchSmartStatistics).toHaveBeenCalledWith(
        expect.objectContaining({ smartSearchDto: expect.objectContaining({ query: 'dogs' }) }),
        expect.anything(),
      ),
    );
    await type(input, 'cats');
    const scopes = screen.getByRole('radiogroup', { name: 'Search scope' });
    await waitFor(() => expect(within(scopes).getByRole('radio', { name: /Library/ })).toHaveTextContent('3'));

    // the aborted request for "dogs" answers last; its count is dropped
    answerOld({ total: 999, capped: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(scopes).getByRole('radio', { name: /Library/ })).not.toHaveTextContent('999');
    expect(within(scopes).getByRole('radio', { name: /Library/ })).toHaveTextContent('3');
  });

  it('saves the compiled search, with ids and no typed names, to the account preferences', async () => {
    const { input } = setup();
    await waitFor(() => expect(sdkMock.getMyPreferences).toHaveBeenCalled());
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await type(input, 'person:Jamie ');
    await type(input, 'sunset');
    await fireEvent.click(screen.getByRole('button', { name: 'Save search' }));
    const dialog = await screen.findByRole('dialog', { name: 'Save search' });
    const name = within(dialog).getByRole('textbox', { name: 'Name' });
    expect(name).toHaveValue('person:Jamie sunset');
    await fireEvent.input(name, { target: { value: 'Sunsets' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: /Saved search/ }));

    await waitFor(() => expect(sdkMock.updateMyPreferences).toHaveBeenCalled());
    const [{ userPreferencesUpdateDto }] = sdkMock.updateMyPreferences.mock.calls[0];
    expect(userPreferencesUpdateDto.expectedRevision).toBe('r1');
    const [saved] = userPreferencesUpdateDto.savedSearches!;
    expect(saved.name).toBe('Sunsets');
    expect(saved.query).toMatchObject({ mode: 'smart', text: 'sunset', filter: { personIds: { all: [JAMIE] } } });
    expect(JSON.stringify(saved.query)).not.toContain('Jamie');
  });

  it('opens a saved search with its chips rebuilt from the ids, and deletes one from its own button', async () => {
    sdkMock.getMyPreferences.mockResolvedValue({
      savedSearches: [
        {
          name: 'Jamie hikes',
          query: { ...emptyDiscoveryQuery(), mode: 'smart', text: 'hike', filter: { personIds: { all: [JAMIE] } } },
        },
      ],
      revision: 'r1',
    } as never);
    const { input } = setup();
    const option = await screen.findByRole('option', { name: /Jamie hikes/ });
    expect(within(option).queryByRole('button')).not.toBeInTheDocument();
    await fireEvent.click(option);
    expect(await screen.findByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
    expect(input).toHaveValue('hike');

    await fireEvent.click(screen.getByRole('button', { name: 'Remove Jamie' }));
    await fireEvent.input(input, { target: { value: '' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Delete saved search Jamie hikes' }));
    await waitFor(() =>
      expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith({
        userPreferencesUpdateDto: { savedSearches: [], expectedRevision: 'r1' },
      }),
    );

    // The deletion can be taken back: Undo saves the same search under the same name.
    expect(await screen.findByText('Deleted “Jamie hikes”')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(sdkMock.updateMyPreferences).toHaveBeenLastCalledWith({
        userPreferencesUpdateDto: {
          savedSearches: [expect.objectContaining({ name: 'Jamie hikes' })],
          expectedRevision: 'r2',
        },
      }),
    );
  });

  it('reads a URL search back as typed chips and keeps a legacy search unchanged until edited', async () => {
    const query: DiscoveryQuery = {
      ...emptyDiscoveryQuery(),
      text: 'IMG',
      filter: { personIds: { all: [JAMIE] }, city: { eq: 'Banff' } },
    };
    const { input, onClose } = setup(query, { unsupported: ['withDeleted'] });
    expect(await screen.findByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Banff' })).toBeInTheDocument();
    // The page's own text mode is kept, not replaced by smart search
    expect(screen.getByRole('button', { name: 'Search mode: Filename' })).toBeInTheDocument();
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(goto).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps arrows and Enter out of the hidden results in the Advanced view', async () => {
    const { input } = setup();
    await type(input, 'IMG');
    await screen.findByRole('option', { name: 'IMG_0002.jpg' });
    await fireEvent.click(screen.getByRole('button', { name: 'Advanced filters' }));
    await fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(vi.mocked(goto).mock.calls[0][0]).toMatch(/^\/search\?dq=/);
  });

  it('removes the chip that was clicked, never a neighbour, and ignores a repeated token', async () => {
    const { input } = setup();
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await type(input, 'place:Banff person:Jamie place:Banff ');
    expect(screen.getAllByRole('button', { name: 'Remove Banff' })).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Banff' }));
    expect(screen.getByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Banff' })).not.toBeInTheDocument();
  });
  it('drops a person chip that stops resolving after a lock, without ever showing the name', async () => {
    const { input } = setup();
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await type(input, 'person:Jamie place:Banff ');
    expect(await screen.findByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
    const people = deferredPeople();
    sdkMock.getAllPeople.mockReturnValue(people.promise as never);
    sdkMock.searchAssetStatistics.mockClear();
    eventManager.emit('SessionLocked');
    // Held back at once: no Jamie chip, greyed or not, while the vocabulary reloads
    await waitFor(() => expect(screen.queryByText(/Jamie/)).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Remove Banff' })).toBeInTheDocument();
    people.resolve({ people: [], total: 0, hidden: 0, hasNextPage: false });
    expect(await screen.findByText("A filter that's no longer available was removed.")).toBeInTheDocument();
    expect(screen.queryByText(/Jamie/)).not.toBeInTheDocument();
    await waitFor(() => expect(sdkMock.searchAssetStatistics).toHaveBeenCalled());
    const bodies = sdkMock.searchAssetStatistics.mock.calls.map(([{ statisticsSearchDto }]) =>
      statisticsDto(statisticsSearchDto),
    );
    expect(bodies.every((body) => !body.includes(JAMIE) && !body.includes('person:Jamie'))).toBe(true);
  });

  it('brings a person chip back after an unlock when the person still resolves', async () => {
    const { input } = setup();
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await type(input, 'person:Jamie ');
    expect(await screen.findByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument();
    const calls = sdkMock.getAllPeople.mock.calls.length;
    eventManager.emit('SessionAccessChanged', { isElevated: true });
    await waitFor(() => expect(sdkMock.getAllPeople.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Jamie' })).toBeInTheDocument());
    expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
  });

  // ACCOUNT-P3: Search › "Include archived items" reaches every count the palette asks for.
  it.each([
    [true, { in: ['timeline', 'archive'] }],
    [false, { eq: 'timeline' }],
  ])('with Include archived items %s, counts over %j', async (includeArchived, visibility) => {
    authManager.setUser({ id: 'user-1' } as never);
    authManager.setPreferences({
      search: { includeArchived },
      privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } },
    } as never);
    try {
      setup();
      await waitFor(() =>
        expect(sdkMock.searchAssetStatistics).toHaveBeenLastCalledWith(
          { statisticsSearchDto: expect.objectContaining({ filter: expect.objectContaining({ visibility }) }) },
          expect.anything(),
        ),
      );
      expect(sdkMock.searchFacets).toHaveBeenLastCalledWith(
        { searchFacetsDto: expect.objectContaining({ filter: expect.objectContaining({ visibility }) }) },
        expect.anything(),
      );
    } finally {
      authManager.reset();
    }
  });
});
