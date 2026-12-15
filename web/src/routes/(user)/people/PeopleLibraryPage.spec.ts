import { PeopleSort, PersonMergeVerdict, PersonSplitVerdict, QueueName, type DurableQueueRun } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { get } from 'svelte/store';
import { vi } from 'vitest';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { peopleGridSort } from '$lib/stores/preferences.store';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import PeoplePage from './+page.svelte';
import { PEOPLE_PAGE_SIZE } from './people-page';

// A small page size keeps the rendered grid cheap; the page reads it from this module.
vi.mock(import('./people-page'), () => ({ PEOPLE_PAGE_SIZE: 2, WAITING_REFRESH_MS: 25 }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/people') } }));
const flags = vi.hoisted(() => ({ facialRecognition: true }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: flags } }));
vi.mock('$lib/components/layouts/UserPageLayout.svelte', async () => {
  return await import('@test-data/mocks/UserPageLayout.mock.svelte');
});

type Data = ComponentProps<typeof PeoplePage>['data'];
const data = (people: ReturnType<typeof peopleListItemFactory.build>[], hasNextPage: boolean): Data => ({
  error: undefined,
  meta: { title: 'People' },
  asset: undefined,
  people: { people, total: people.length, hidden: 0, hasNextPage },
});
const page = (size: number, prefix: string) =>
  Array.from({ length: size }, (_, index) => peopleListItemFactory.build({ id: `${prefix}${index}`, isHidden: false }));

// The sort is remembered between visits; every test starts from the default.
beforeEach(() => peopleGridSort.set('name'));

// FL-37 / large-library pagination: the People grid loads page 1 up front, fetches subsequent pages
// incrementally as the user scrolls, bounds re-reads to loaded pages (1 page while scanning), and
// queries the server for sort/search when additional pages exist.
describe('People library page loading', () => {
  let observers: { callback: IntersectionObserverCallback; observed: Element[] }[];
  const triggerEndVisible = () => {
    const active = observers.findLast((observer) => observer.observed.length > 0);
    const target = active?.observed.at(-1);
    if (active && target) {
      active.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], {} as IntersectionObserver);
    }
  };

  beforeEach(() => {
    vi.resetAllMocks();
    observers = [];
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(function (callback: IntersectionObserverCallback) {
        const record = { callback, observed: [] as Element[] };
        observers.push(record);
        return {
          disconnect: vi.fn(() => {
            record.observed = [];
          }),
          observe: vi.fn((element: Element) => {
            record.observed.push(element);
          }),
          takeRecords: vi.fn(() => []),
          unobserve: vi.fn(),
        };
      }),
    );
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 0, videos: 0, total: 0 });
  });

  it('does not eagerly fetch remaining pages on mount, and loads pages incrementally on scroll', async () => {
    const pages = 4;
    sdkMock.getAllPeople.mockImplementation((options) => {
      const number = options?.page ?? 1;
      return Promise.resolve({
        people: page(PEOPLE_PAGE_SIZE, `p${number}-`),
        total: 99_999,
        hidden: 0,
        hasNextPage: number < pages,
      });
    });
    const { container } = render(PeoplePage, { data: data(page(PEOPLE_PAGE_SIZE, 'p1-'), true) });

    // No eager waterfall on mount: only page 1 is shown until the grid reaches its end.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sdkMock.getAllPeople).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.pl-card')).toHaveLength(PEOPLE_PAGE_SIZE);

    // Reaching the end loads only page 2 (not pages 3 and 4).
    triggerEndVisible();
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(2 * PEOPLE_PAGE_SIZE));
    expect(sdkMock.getAllPeople).toHaveBeenCalledExactlyOnceWith(
      { withHidden: true, page: 2, size: PEOPLE_PAGE_SIZE, sort: PeopleSort.Name },
      { signal: expect.any(AbortSignal) },
    );

    // Reaching the new last card loads page 3.
    triggerEndVisible();
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(3 * PEOPLE_PAGE_SIZE));
    expect(sdkMock.getAllPeople).toHaveBeenCalledTimes(2);
    expect(sdkMock.getAllPeople).toHaveBeenLastCalledWith(
      { withHidden: true, page: 3, size: PEOPLE_PAGE_SIZE, sort: PeopleSort.Name },
      { signal: expect.any(AbortSignal) },
    );
  });

  // FL-1801: a re-read gathers the loaded pages and replaces the list once, keeping every mounted card
  // intact and never pulling unloaded pages beyond what the user has loaded.
  it('keeps every card mounted through a bounded re-read of the loaded pages', async () => {
    const everyone = [...page(PEOPLE_PAGE_SIZE, 'a'), ...page(PEOPLE_PAGE_SIZE, 'b'), ...page(2, 'c')];
    const pageOf = (number: number) => everyone.slice((number - 1) * PEOPLE_PAGE_SIZE, number * PEOPLE_PAGE_SIZE);
    sdkMock.getAllPeople.mockImplementation((options) => {
      const number = options?.page ?? 1;
      return Promise.resolve({ people: pageOf(number), total: 6, hidden: 0, hasNextPage: number < 3 });
    });
    sdkMock.getMergeSuggestions.mockResolvedValue({
      suggestions: [{ person: everyone[0], suggestion: everyone[3], distance: 0.3 }] as never,
    });
    const { container } = render(PeoplePage, { data: data(pageOf(1), true) });

    // Load page 2 via scroll; page 3 remains unloaded.
    triggerEndVisible();
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(4));
    const before = [...container.querySelectorAll('.pl-card')];
    const reads = sdkMock.getAllPeople.mock.calls.length;
    const seen: number[] = [];
    const observer = new MutationObserver(() => {
      seen.push(container.querySelectorAll('.pl-card').length);
    });
    observer.observe(container, { childList: true, subtree: true });

    // A merge makes the page re-read only the 2 loaded pages (never page 3).
    sdkMock.setMergeVerdict.mockResolvedValue({
      personId: everyone[0].id,
      suggestionId: 'someone-else',
      verdict: PersonMergeVerdict.Same,
      createdAt: '2026-11-26T00:00:00.000Z',
    });
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_people_merge_suggestion_accept' }));
    await waitFor(() => expect(sdkMock.getAllPeople.mock.calls.length).toBe(reads + 2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();

    const after = [...container.querySelectorAll('.pl-card')];
    expect(after).toHaveLength(4);
    // the very same elements: none was destroyed and built again
    for (const [index, card] of after.entries()) {
      expect(card).toBe(before[index]);
    }
    // and the grid never dropped to the first page on the way
    expect(seen.every((count) => count === 4)).toBe(true);
    expect(sdkMock.getAllPeople.mock.calls.slice(reads).map(([options]) => options)).toEqual([
      { withHidden: true, size: PEOPLE_PAGE_SIZE, sort: PeopleSort.Name },
      { withHidden: true, page: 2, size: PEOPLE_PAGE_SIZE, sort: PeopleSort.Name },
    ]);
  });

  // a page read before a change must not put the old value back when the re-read finishes
  it('keeps a change made while a re-read is still reading its later loaded page', async () => {
    const [first, second, third] = page(3, 'a');
    let resolveSecondPage: (value: never) => void = () => {};
    sdkMock.getAllPeople
      .mockResolvedValueOnce({ people: [third], total: 3, hidden: 0, hasNextPage: false })
      .mockImplementation((options) =>
        options?.page === 2
          ? new Promise((resolve) => (resolveSecondPage = resolve))
          : Promise.resolve({ people: [first, second], total: 3, hidden: 0, hasNextPage: true }),
      );
    sdkMock.getMergeSuggestions.mockResolvedValue({
      suggestions: [{ person: first, suggestion: second, distance: 0.3 }] as never,
    });
    sdkMock.setMergeVerdict.mockResolvedValue({
      personId: first.id,
      suggestionId: 'someone-else',
      verdict: PersonMergeVerdict.Same,
      createdAt: '2026-11-26T00:00:00.000Z',
    });
    sdkMock.updatePerson.mockResolvedValue({ ...first, isFavorite: true });
    const { container } = render(PeoplePage, { data: data([first, second], true) });

    // Load page 2 so loadedPages = 2.
    triggerEndVisible();
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(3));

    // the merge starts a re-read; its first page answers and its second is still on the way
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_people_merge_suggestion_accept' }));
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalledTimes(3));
    await fireEvent.click(container.querySelector(':scope .pl-menu button')!);
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'favorite' }));
    await waitFor(() => expect(container.querySelectorAll('.pl-badge.favorite')).toHaveLength(1));

    resolveSecondPage({ people: [third], total: 3, hidden: 0, hasNextPage: false } as never);

    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(3));
    expect(container.querySelectorAll('.pl-badge.favorite')).toHaveLength(1);
  });

  it('bounds scanning polls to page 1 with a timeout instead of cascading through every page', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    sdkMock.getAllPeople.mockImplementation(() =>
      Promise.resolve({
        people: page(PEOPLE_PAGE_SIZE, 'a'),
        total: 100,
        hidden: 0,
        hasNextPage: true,
        scanning: true,
      }),
    );
    render(PeoplePage, {
      data: { ...data([], false), people: { people: [], total: 0, hidden: 0, hasNextPage: false, scanning: true } },
    });

    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled(), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Every poll tick only requests page 1 (never page 2+) and carries an AbortSignal.timeout.
    for (const [options] of sdkMock.getAllPeople.mock.calls) {
      expect(options?.page).toBeUndefined();
    }
    expect(timeout.mock.calls.length).toBeGreaterThanOrEqual(sdkMock.getAllPeople.mock.calls.length);
    timeout.mockRestore();
  });

  it('queries the server for sort and search when more pages remain, and keeps toolbar visible on empty search', async () => {
    const [ada, bob] = [
      peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false, assetCount: 2 }),
      peopleListItemFactory.build({ id: 'bob', name: 'Bob', isHidden: false, assetCount: 10 }),
    ];
    const zoe = peopleListItemFactory.build({ id: 'zoe', name: 'Zoe', isHidden: false, assetCount: 5 });
    sdkMock.getAllPeople.mockImplementation((options) => {
      if (options?.name === 'zoe') {
        return Promise.resolve({ people: [zoe], total: 1, hidden: 0, hasNextPage: false });
      }
      if (options?.name === 'nobody') {
        return Promise.resolve({ people: [], total: 0, hidden: 0, hasNextPage: false });
      }
      return Promise.resolve({ people: [bob, ada], total: 50, hidden: 0, hasNextPage: true });
    });

    const { container } = render(PeoplePage, { data: data([ada, bob], true) });

    // Changing sort re-queries page 1 with the chosen server sort.
    await fireEvent.change(screen.getByRole('combobox', { name: 'frameleaf_people_sort' }), {
      target: { value: 'count' },
    });
    await waitFor(() =>
      expect(sdkMock.getAllPeople).toHaveBeenCalledWith(
        { withHidden: true, size: PEOPLE_PAGE_SIZE, sort: PeopleSort.Count },
        { signal: expect.any(AbortSignal) },
      ),
    );

    // Searching debounces and queries the server with `name`.
    const searchInput = screen.getByRole('searchbox', { name: 'frameleaf_people_find_a_person' });
    await fireEvent.input(searchInput, { target: { value: 'zoe' } });
    await waitFor(() =>
      expect(sdkMock.getAllPeople).toHaveBeenCalledWith(
        { withHidden: true, size: PEOPLE_PAGE_SIZE, sort: PeopleSort.Count, name: 'zoe' },
        { signal: expect.any(AbortSignal) },
      ),
    );
    expect(container.querySelectorAll('.pl-card')).toHaveLength(1);

    // An empty server search shows "no match" without hiding the toolbar.
    await fireEvent.input(searchInput, { target: { value: 'nobody' } });
    await waitFor(() => expect(screen.getByText('frameleaf_people_no_match')).toBeInTheDocument());
    expect(screen.getByRole('searchbox', { name: 'frameleaf_people_find_a_person' })).toBeInTheDocument();
  });

  it('aborts an in-flight page load once the page is destroyed', async () => {
    let signal: AbortSignal | null | undefined;
    let resolveSecond: (value: never) => void = () => {};
    sdkMock.getAllPeople.mockImplementationOnce((_, opts) => {
      signal = opts?.signal;
      return new Promise((resolve) => (resolveSecond = resolve));
    });
    const { unmount } = render(PeoplePage, { data: data(page(PEOPLE_PAGE_SIZE, 'a'), true) });
    triggerEndVisible();
    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalledOnce());

    unmount();
    expect(signal?.aborted).toBe(true);
    resolveSecond({ people: page(PEOPLE_PAGE_SIZE, 'b'), total: 9, hidden: 0, hasNextPage: true } as never);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sdkMock.getAllPeople).toHaveBeenCalledOnce();
  });
});

// DISCOVERY-P1/P3: the title, summary and controls share the page's one-row header, and Show hidden
// is always offered, as in the prototype.
describe('People library header', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 0, videos: 0, total: 0 });
  });

  it('offers Show hidden with nobody hidden, and reveals hidden people when pressed', async () => {
    const shown = peopleListItemFactory.build({ id: 'shown', name: 'Ada', isHidden: false });
    const { container } = render(PeoplePage, { data: data([shown], false) });

    const header = container.querySelector('.pl-header');
    expect(header?.querySelector('h1')?.textContent).toBe('people');
    const toggle = screen.getByRole('button', { name: 'frameleaf_people_show_hidden' });
    expect(header?.contains(toggle)).toBe(true);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    await fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'frameleaf_people_hide_hidden' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
});

// FL-57: the banner's answers go to the server as verdicts; "ignore" is about the reviewed person
// alone, so every suggestion naming them leaves the queue.
describe('People library merge suggestions', () => {
  const [ada, eve, bob] = [
    peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false }),
    peopleListItemFactory.build({ id: 'eve', name: 'Eve', isHidden: false }),
    peopleListItemFactory.build({ id: 'bob', name: 'Bob', isHidden: false }),
  ];
  const suggestion = (person: typeof ada, other: typeof ada) => ({
    person,
    suggestion: other,
    distance: 0.2,
    personEvidence: null,
    suggestionEvidence: null,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 0, videos: 0, total: 0 });
    sdkMock.getAllPeople.mockResolvedValue({ people: [ada, eve, bob], total: 3, hidden: 0, hasNextPage: false });
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getMergeSuggestions.mockResolvedValue({
      suggestions: [suggestion(ada, eve), suggestion(ada, bob), suggestion(eve, bob)],
    });
  });

  it('stops suggesting the reviewed person with anyone', async () => {
    sdkMock.setMergeVerdict.mockResolvedValue({
      personId: 'ada',
      suggestionId: 'ada',
      verdict: PersonMergeVerdict.Ignore,
      createdAt: '2026-09-25T00:00:00.000Z',
    });
    render(PeoplePage, { data: data([ada, eve, bob], false) });

    // the quiet answers are in the banner's "More answers" menu
    await fireEvent.click(
      await screen.findByRole('button', { name: 'frameleaf_people_merge_suggestion_more_answers' }),
    );
    await fireEvent.click(await screen.findByText('frameleaf_people_merge_suggestion_ignore'));
    await waitFor(() =>
      expect(sdkMock.setMergeVerdict).toHaveBeenCalledWith({
        personMergeVerdictCreateDto: { personId: 'ada', suggestionId: 'ada', verdict: PersonMergeVerdict.Ignore },
      }),
    );
    // only the pair without Ada is left to review
    await waitFor(() => expect(screen.queryByText('frameleaf_people_merge_suggestion_more')).toBeNull());
    expect(screen.getByText('frameleaf_people_merge_suggestion_question')).toBeTruthy();
  });

  it('merges on "Yes, merge" through the same verdict', async () => {
    const emit = vi.spyOn(eventManager, 'emit');
    sdkMock.setMergeVerdict.mockResolvedValue({
      personId: 'ada',
      suggestionId: 'eve',
      verdict: PersonMergeVerdict.Same,
      createdAt: '2026-09-25T00:00:00.000Z',
    });
    render(PeoplePage, { data: data([ada, eve, bob], false) });

    await fireEvent.click(await screen.findByText('frameleaf_people_merge_suggestion_accept'));
    await waitFor(() =>
      expect(sdkMock.setMergeVerdict).toHaveBeenCalledWith({
        personMergeVerdictCreateDto: { personId: 'ada', suggestionId: 'eve', verdict: PersonMergeVerdict.Same },
      }),
    );
    expect(sdkMock.mergePeople).not.toHaveBeenCalled();
    // open viewers, search chips and person pages follow the merge
    await waitFor(() =>
      expect(emit).toHaveBeenCalledWith('PersonFacesChange', { personIds: ['ada', 'eve'], removedPersonIds: ['eve'] }),
    );
  });

  it('lets the next suggestion be answered while the people list reloads', async () => {
    sdkMock.setMergeVerdict.mockResolvedValue({
      personId: 'ada',
      suggestionId: 'eve',
      verdict: PersonMergeVerdict.Same,
      createdAt: '2026-09-25T00:00:00.000Z',
    });
    render(PeoplePage, { data: data([ada, eve, bob], false) });
    const accept = await screen.findByRole('button', { name: 'frameleaf_people_merge_suggestion_accept' });
    sdkMock.getAllPeople.mockReturnValue(new Promise(() => {}));

    await fireEvent.click(accept);

    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'frameleaf_people_merge_suggestion_accept' })).toBeEnabled(),
    );
  });
});

// FL-1385: "Is this all one person?" waits behind the merge suggestions; "No, split them" moves the
// faces on the server and the toast's Undo merges the new person back.
describe('People library mixed-person question', () => {
  const jamie = peopleListItemFactory.build({ id: 'jamie', name: 'Jamie', isHidden: false });
  const split = {
    person: jamie,
    faceCount: 4,
    totalFaceCount: 12,
    distance: 0.9,
    personEvidence: [],
    otherEvidence: [],
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 0, videos: 0, total: 0 });
    sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [split] });
    sdkMock.getAllPeople.mockResolvedValue({ people: [jamie], total: 1, hidden: 0, hasNextPage: false });
  });

  it('splits on "No, split them" and tells everything showing the person', async () => {
    sdkMock.setSplitVerdict.mockResolvedValue({
      personId: 'jamie',
      verdict: PersonSplitVerdict.Split,
      newPersonId: 'someone-new',
      movedFaceCount: 4,
    });
    const changed = vi.fn();
    const off = eventManager.on({ PersonFacesChange: changed });
    render(PeoplePage, { data: data([jamie], false) });

    await fireEvent.click(await screen.findByText('frameleaf_people_split_suggestion_split'));

    await waitFor(() =>
      expect(sdkMock.setSplitVerdict).toHaveBeenCalledWith({
        personSplitVerdictCreateDto: { personId: 'jamie', verdict: PersonSplitVerdict.Split },
      }),
    );
    await waitFor(() => expect(screen.queryByText('frameleaf_people_split_suggestion_question')).toBeNull());
    expect(changed).toHaveBeenCalledWith({ personIds: ['jamie', 'someone-new'], removedPersonIds: [] });
    off();
  });

  it('stores "Yes, all Jamie" and stops asking', async () => {
    sdkMock.setSplitVerdict.mockResolvedValue({
      personId: 'jamie',
      verdict: PersonSplitVerdict.Same,
      newPersonId: null,
      movedFaceCount: 0,
    });
    render(PeoplePage, { data: data([jamie], false) });

    await fireEvent.click(await screen.findByText('frameleaf_people_split_suggestion_same'));

    await waitFor(() =>
      expect(sdkMock.setSplitVerdict).toHaveBeenCalledWith({
        personSplitVerdictCreateDto: { personId: 'jamie', verdict: PersonSplitVerdict.Same },
      }),
    );
    await waitFor(() => expect(screen.queryByText('frameleaf_people_split_suggestion_question')).toBeNull());
    expect(sdkMock.mergePeople).not.toHaveBeenCalled();
  });

  it('reads the suggestions again when an answer fails, so a stale one does not block the rest', async () => {
    sdkMock.setSplitVerdict.mockRejectedValue(new Error('Split suggestion not found'));
    render(PeoplePage, { data: data([jamie], false) });
    const button = await screen.findByText('frameleaf_people_split_suggestion_same');
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });

    await fireEvent.click(button);

    await waitFor(() => expect(sdkMock.getSplitSuggestions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('frameleaf_people_split_suggestion_question')).toBeNull());
  });

  it('waits behind a merge suggestion', async () => {
    const other = peopleListItemFactory.build({ id: 'other', name: 'Jay', isHidden: false });
    sdkMock.getMergeSuggestions.mockResolvedValue({
      suggestions: [
        { person: jamie, suggestion: other, distance: 0.2, personEvidence: null, suggestionEvidence: null },
      ],
    });
    render(PeoplePage, { data: data([jamie, other], false) });

    expect(await screen.findByText('frameleaf_people_merge_suggestion_question')).toBeTruthy();
    expect(screen.queryByText('frameleaf_people_split_suggestion_question')).toBeNull();
  });
});

// FL-1408 (M9): with nobody to show, the page says why instead of "No people yet".
describe('People library with nobody found', () => {
  const nobody = (scanning?: boolean): Data => ({
    ...data([], false),
    people: { people: [], total: 0, hidden: 0, hasNextPage: false, scanning },
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 12, videos: 0, total: 12 });
    // the waiting page re-reads People; by default it still finds nobody and photos still wait
    sdkMock.getAllPeople.mockResolvedValue({ people: [], total: 0, hidden: 0, hasNextPage: false, scanning: true });
    flags.facialRecognition = true;
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
  });

  afterEach(() => {
    flags.facialRecognition = true;
  });

  it('says face recognition is turned off, offers the setting, and asks for no merges', async () => {
    flags.facialRecognition = false;
    render(PeoplePage, { data: nobody() });

    expect(screen.getByRole('heading', { name: 'frameleaf_people_faces_off_title' })).toBeInTheDocument();
    expect(screen.getByText('frameleaf_people_faces_off_description')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'frameleaf_people_faces_off_action' })).toHaveAttribute(
      'href',
      expect.stringContaining('intelligence'),
    );
    expect(screen.queryByText('frameleaf_people_empty_title')).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sdkMock.getMergeSuggestions).not.toHaveBeenCalled();
    expect(sdkMock.getSplitSuggestions).not.toHaveBeenCalled();
  });

  it('tells someone who cannot change the setting who can, with no button', () => {
    flags.facialRecognition = false;
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    render(PeoplePage, { data: nobody() });

    expect(screen.getByText('frameleaf_people_faces_off_description_member')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'frameleaf_people_faces_off_action' })).not.toBeInTheDocument();
  });

  // The wording follows the queue state Activity and Background work show, so they never disagree.
  const faceQueue = (patch: Partial<DurableQueueRun>): DurableQueueRun => ({
    name: QueueName.FaceDetection,
    isPaused: false,
    canPause: true,
    active: 0,
    waiting: 0,
    processed: 0,
    total: 0,
    startedAt: null,
    ...patch,
  });
  const work = (queues: DurableQueueRun[], canManageQueues = true) =>
    sdkMock.getRunningJobs.mockResolvedValue({ operations: [], memoryExports: [], queues, canManageQueues } as never);

  it('says face recognition is working through the library while its queue runs', async () => {
    work([faceQueue({ active: 2, waiting: 40, total: 42 })]);
    render(PeoplePage, { data: nobody(true) });

    expect(await screen.findByRole('heading', { name: 'frameleaf_people_scanning_title' })).toBeInTheDocument();
    expect(screen.getByText('frameleaf_people_scanning_description')).toBeInTheDocument();
    expect(screen.queryByText('frameleaf_people_empty_title')).not.toBeInTheDocument();
  });

  it('says paused, not working, while Background work says Paused, and offers its settings', async () => {
    work([faceQueue({ isPaused: true, waiting: 40, total: 40 })]);
    render(PeoplePage, { data: nobody(true) });

    expect(await screen.findByRole('heading', { name: 'frameleaf_people_scan_paused_title' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'frameleaf_people_scanning_title' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'frameleaf_activity_work_settings' })).toHaveAttribute(
      'href',
      expect.stringContaining('processing'),
    );
  });

  it('says the work is saved for the night while quiet hours hold it', async () => {
    work([faceQueue({ heldForNight: true, resumesAt: '2026-10-31T06:00:00.000Z', state: 'paused', waiting: 40 })]);
    render(PeoplePage, { data: nobody(true) });

    expect(await screen.findByRole('heading', { name: 'frameleaf_people_scan_tonight_title' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'frameleaf_activity_work_settings' })).not.toBeInTheDocument();
  });

  it('says it has not started yet while the work waits its turn', async () => {
    work([faceQueue({ waiting: 40, total: 40 })]);
    render(PeoplePage, { data: nobody(true) });

    expect(await screen.findByRole('heading', { name: 'frameleaf_people_scan_waiting_title' })).toBeInTheDocument();
  });

  it('claims no state for someone the server sends no queues to', async () => {
    work([], false);
    render(PeoplePage, { data: nobody(true) });

    expect(await screen.findByRole('heading', { name: 'frameleaf_people_scan_pending_title' })).toBeInTheDocument();
    expect(screen.getByText('frameleaf_people_scan_pending_description')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'frameleaf_people_scanning_title' })).not.toBeInTheDocument();
    expect(screen.queryByText('frameleaf_people_empty_title')).not.toBeInTheDocument();
  });

  // FL-1419: the waiting page updates by itself, with or without queue state
  it('shows the first people as soon as they are found, without a reload', async () => {
    work([], false);
    const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false });
    sdkMock.getAllPeople.mockResolvedValue({ people: [ada], total: 1, hidden: 0, hasNextPage: false });
    const { container } = render(PeoplePage, { data: nobody(true) });

    expect(screen.getByTestId('frameleaf-empty-state')).toBeInTheDocument();
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(1));
    expect(screen.queryByTestId('frameleaf-empty-state')).not.toBeInTheDocument();

    // nothing waits any more, so it stops asking
    const asked = sdkMock.getAllPeople.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(sdkMock.getAllPeople.mock.calls.length).toBe(asked);
  });

  it('says "No people yet" once everything has been looked through and nobody was found', async () => {
    work([], false);
    sdkMock.getAllPeople.mockResolvedValue({ people: [], total: 0, hidden: 0, hasNextPage: false });
    render(PeoplePage, { data: nobody(true) });

    expect(await screen.findByRole('heading', { name: 'frameleaf_people_empty_title' })).toBeInTheDocument();
    expect(screen.getByText('frameleaf_people_empty_description')).toBeInTheDocument();
  });

  it('keeps the notice, and says nothing, when a re-read fails', async () => {
    work([], false);
    sdkMock.getAllPeople.mockRejectedValue(new Error('offline'));
    render(PeoplePage, { data: nobody(true) });

    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole('heading', { name: 'frameleaf_people_scan_pending_title' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('waits for a slow answer instead of asking again and discarding it', async () => {
    work([], false);
    const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false });
    let answer: (value: never) => void = () => {};
    sdkMock.getAllPeople.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { container } = render(PeoplePage, { data: nobody(true) });

    await waitFor(() => expect(sdkMock.getAllPeople).toHaveBeenCalledOnce());
    // several turns pass while the server is still thinking
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(sdkMock.getAllPeople).toHaveBeenCalledOnce();
    // a background read gives up by itself, so a stalled one cannot block the page for good
    expect(sdkMock.getAllPeople.mock.calls[0][1]).toEqual({ signal: expect.any(AbortSignal) });

    answer({ people: [ada], total: 1, hidden: 0, hasNextPage: false } as never);
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(1));
  });

  // FL-1457 (FL-1419 leftover): a read that ran out of time is given up quietly, and the next turn asks again.
  it('asks again on the next turn after a read that timed out, and shows what that one finds', async () => {
    work([], false);
    const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false });
    sdkMock.getAllPeople
      .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
      .mockResolvedValue({ people: [ada], total: 1, hidden: 0, hasNextPage: false });
    const { container } = render(PeoplePage, { data: nobody(true) });

    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(1));
    expect(sdkMock.getAllPeople.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not re-read a page that is not waiting', async () => {
    render(PeoplePage, { data: nobody(false) });

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(sdkMock.getAllPeople).not.toHaveBeenCalled();
  });

  it('says "No people yet" in the one empty-page pattern, with no controls and no action (FL-1412)', () => {
    render(PeoplePage, { data: nobody(false) });

    const empty = screen.getByTestId('frameleaf-empty-state');
    expect(within(empty).getByRole('heading', { name: 'frameleaf_people_empty_title' })).toBeInTheDocument();
    expect(empty).toHaveTextContent('frameleaf_people_empty_description');
    expect(within(empty).queryByRole('button')).toBeNull();
    expect(within(empty).queryByRole('link')).toBeNull();
    // Nobody to find, sort, show or hide.
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'frameleaf_people_show_hidden' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'frameleaf_people_choose_who_appears' })).toBeNull();
  });

  it('keeps the people it has when face recognition is turned off later', () => {
    flags.facialRecognition = false;
    const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false });
    const { container } = render(PeoplePage, { data: data([ada], false) });

    expect(container.querySelectorAll('.pl-card')).toHaveLength(1);
    expect(screen.queryByTestId('frameleaf-empty-state')).not.toBeInTheDocument();
  });
});

// FL-2141: tick several people (Shift-click for a run, or every unnamed one) and hide them in one request.
describe('People library bulk hide', () => {
  const crowd = () => [
    peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false }),
    peopleListItemFactory.build({ id: 'ben', name: 'Ben', isHidden: false }),
    peopleListItemFactory.build({ id: 'cy', name: 'Cy', isHidden: false }),
    peopleListItemFactory.build({ id: 'x1', name: '', isHidden: false }),
    peopleListItemFactory.build({ id: 'x2', name: '', isHidden: false }),
  ];
  const card = (container: HTMLElement, index: number) =>
    container.querySelectorAll<HTMLButtonElement>('.pl-select')[index];

  beforeEach(() => {
    vi.resetAllMocks();
    flags.facialRecognition = true;
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 0, videos: 0, total: 0 });
  });

  it('turns cards into tick targets, with no menus or renaming, and offers nothing to hide yet', async () => {
    const { container } = render(PeoplePage, { data: data(crowd(), false) });

    await fireEvent.click(screen.getByRole('button', { name: 'select' }));

    expect(container.querySelectorAll('.pl-select')).toHaveLength(5);
    expect(container.querySelector('.pl-menu')).toBeNull();
    expect(container.querySelector('.pl-add-name')).toBeNull();
    expect(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' })).toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(container.querySelector('.pl-select')).toBeNull();
    expect(container.querySelectorAll('.pl-menu')).toHaveLength(5);
  });

  it('hides a Shift-clicked run and the unnamed people in one request, and Undo shows them again', async () => {
    sdkMock.updatePeople.mockImplementation(({ peopleUpdateDto }) =>
      Promise.resolve(peopleUpdateDto.people.map(({ id }) => ({ id, success: true }))),
    );
    const show = vi.spyOn(toastManager, 'show');
    const { container } = render(PeoplePage, { data: data(crowd(), false) });
    await fireEvent.click(screen.getByRole('button', { name: 'select' }));

    // Ada, then Shift-click Ben: everyone between the two clicks. Cy is left alone.
    await fireEvent.click(card(container, 0));
    await fireEvent.click(card(container, 1), { shiftKey: true });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_select_unnamed' }));
    expect(container.querySelectorAll('.pl-card.is-selected')).toHaveLength(4);

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' }));

    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(1));
    expect(sdkMock.updatePeople).toHaveBeenCalledTimes(1);
    expect(sdkMock.updatePeople.mock.calls[0][0].peopleUpdateDto.people).toEqual(
      ['ada', 'ben', 'x1', 'x2'].map((id) => ({ id, isHidden: true })),
    );
    // select mode is over: the one person left has their menu back
    expect(container.querySelector('.pl-select')).toBeNull();

    // the toast: how many were hidden, with Undo
    const [toast] = show.mock.calls.at(-1) as unknown as [{ description: string; button: { onclick: () => unknown } }];
    expect(toast.description).toBe('frameleaf_people_bulk_hidden_status');
    await toast.button.onclick();
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(5));
    expect(sdkMock.updatePeople.mock.calls[1][0].peopleUpdateDto.people).toEqual(
      ['ada', 'ben', 'x1', 'x2'].map((id) => ({ id, isHidden: false })),
    );
  });

  it('offers nothing to hide when everyone selected is hidden already', async () => {
    const hidden = peopleListItemFactory.build({ id: 'gone', name: 'Gone', isHidden: true });
    const { container } = render(PeoplePage, { data: data([...crowd(), hidden], false) });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_show_hidden' }));
    await fireEvent.click(screen.getByRole('button', { name: 'select' }));

    await fireEvent.click(container.querySelector('.is-hidden')!.querySelector<HTMLButtonElement>('.pl-select')!);

    expect(container.querySelectorAll('.pl-card.is-selected')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' })).toBeDisabled();
  });

  it('says how many people Undo could not show again', async () => {
    sdkMock.updatePeople
      .mockResolvedValueOnce([
        { id: 'ada', success: true },
        { id: 'ben', success: true },
      ])
      .mockResolvedValueOnce([
        { id: 'ada', success: true },
        { id: 'ben', success: false },
      ]);
    const show = vi.spyOn(toastManager, 'show');
    const warning = vi.spyOn(toastManager, 'warning');
    const { container } = render(PeoplePage, { data: data(crowd(), false) });
    await fireEvent.click(screen.getByRole('button', { name: 'select' }));
    await fireEvent.click(card(container, 0));
    await fireEvent.click(card(container, 1));
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' }));
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(3));

    const [toast] = show.mock.calls.at(-1) as unknown as [{ button: { onclick: () => unknown } }];
    await toast.button.onclick();

    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(4));
    expect(warning).toHaveBeenCalledWith('frameleaf_people_bulk_show_failed');
  });

  it('holds the selection still while a hide is on its way', async () => {
    let finish!: (value: { id: string; success: boolean }[]) => void;
    sdkMock.updatePeople.mockReturnValue(new Promise((resolve) => (finish = resolve)) as never);
    const { container } = render(PeoplePage, { data: data(crowd(), false) });
    await fireEvent.click(screen.getByRole('button', { name: 'select' }));
    await fireEvent.click(card(container, 0));

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' }));

    expect(screen.getByRole('button', { name: 'frameleaf_people_select_unnamed' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'cancel' })).toBeDisabled();
    await fireEvent.click(card(container, 1));
    expect(container.querySelectorAll('.pl-card.is-selected')).toHaveLength(1);

    finish([{ id: 'ada', success: true }]);
    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(4));
  });

  it('keeps the people the server could not hide, and says how many', async () => {
    sdkMock.updatePeople.mockResolvedValue([
      { id: 'ada', success: true },
      { id: 'ben', success: false },
    ]);
    const warning = vi.spyOn(toastManager, 'warning');
    const { container } = render(PeoplePage, { data: data(crowd(), false) });
    await fireEvent.click(screen.getByRole('button', { name: 'select' }));
    await fireEvent.click(card(container, 0));
    await fireEvent.click(card(container, 1));

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' }));

    await waitFor(() => expect(container.querySelectorAll('.pl-card')).toHaveLength(4));
    expect(warning).toHaveBeenCalledWith('frameleaf_people_bulk_hide_failed');
  });
});

// The sort stays as chosen until it is changed, across visits.
describe('People library remembered sort', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    peopleGridSort.set('name');
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
    sdkMock.getAssetStatistics.mockResolvedValue({ images: 0, videos: 0, total: 0 });
  });

  it('opens in the order chosen on the last visit', async () => {
    const few = peopleListItemFactory.build({ id: 'few', name: 'Ada', assetCount: 1, isHidden: false });
    const many = peopleListItemFactory.build({ id: 'many', name: 'Zed', assetCount: 9, isHidden: false });
    const first = render(PeoplePage, { data: data([few, many], false) });
    expect(screen.getByRole('combobox', { name: 'frameleaf_people_sort' })).toHaveValue('name');

    await fireEvent.change(screen.getByRole('combobox', { name: 'frameleaf_people_sort' }), {
      target: { value: 'count' },
    });
    await waitFor(() => expect(get(peopleGridSort)).toBe('count'));
    first.unmount();

    const { container } = render(PeoplePage, { data: data([few, many], false) });
    expect(screen.getByRole('combobox', { name: 'frameleaf_people_sort' })).toHaveValue('count');
    expect(container.querySelector('.pl-card')).toHaveTextContent('Zed');
  });
});
