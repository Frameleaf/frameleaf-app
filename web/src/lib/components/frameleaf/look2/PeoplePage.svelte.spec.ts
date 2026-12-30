import type { PetResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { goto } from '$app/navigation';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
import { personCategories } from '$lib/frameleaf/person-categories.svelte';
import { toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { deferredPromise } from '@test-data/deferred';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { turnTo } from '@test-data/mocks/address.svelte';
import PeoplePage, { type PeoplePageTools } from './PeoplePage.svelte';

const view = vi.hoisted(() => ({ isV2: true, isAdvanced: false }));
vi.mock('$lib/frameleaf/look.svelte', () => ({ look: view }));
vi.mock('$app/state', async () => import('@test-data/mocks/address.svelte'));
vi.mock('$app/navigation', async () => ({ goto: vi.fn((await import('@test-data/mocks/address.svelte')).turnTo) }));
const info = vi.hoisted(() => ({ onMergedAway: undefined as ((id: string) => void) | undefined }));
vi.mock('$lib/components/frameleaf/look2/PeopleInfo.svelte', () => ({
  default: (_anchor: unknown, props: { onMergedAway: (id: string) => void }) => {
    info.onMergedAway = props.onMergedAway;
  },
}));
vi.mock('$lib/frameleaf/toast', () => ({ toastUndo: vi.fn(), toastAction: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: () => Promise.resolve(true) }));
vi.mock('$lib/components/frameleaf/wildlife/WildlifeChips.svelte', () => ({ default: () => {} }));

const nothing = createRawSnippet(() => ({ render: () => '<span></span>' }));
const nobody = createRawSnippet(() => ({ render: () => '<p>nobody found</p>' }));
const person = (id: string, change: object = {}) =>
  peopleListItemFactory.build({
    id,
    name: id,
    assetCount: 9,
    isHidden: false,
    isFavorite: false,
    categoryIds: [],
    ...change,
  });
const rex = {
  id: 'r',
  name: 'Rex',
  species: 'dog',
  assetCount: 3,
  isHidden: false,
  isFavorite: false,
} as PetResponseDto;

const tools = (people: PeoplePageTools['people'], change: Partial<PeoplePageTools> = {}): PeoplePageTools => {
  const state = $state({
    people,
    sort: 'count' as const,
    showHidden: false,
    hasNextPage: false,
    loading: false,
    selecting: false,
    checkedIds: [] as string[],
    asking: false,
    merges: [],
    splits: [],
    answering: false,
    loadNextPage: vi.fn(),
    exitSelection: vi.fn(),
    acceptMerge: vi.fn(),
    answerMerge: vi.fn(),
    answerSplit: vi.fn(),
    rename: vi.fn(),
    favorite: vi.fn(),
    saveHidden: vi.fn((ids: string[]) => Promise.resolve({ updated: ids, failed: 0 })),
    askAbout: vi.fn(),
    mergeInto: vi.fn(),
    dates: vi.fn(),
    editCategories: vi.fn(),
    changed: vi.fn(),
    mergedAway: vi.fn(),
    empty: nothing,
    notice: nothing,
    ...change,
  });
  return state;
};
const cards = () =>
  [...document.querySelectorAll<HTMLElement>('[data-people-id]')].map((card) => card.dataset.peopleId);
const card = (id: string) => document.querySelector<HTMLElement>(`[data-people-id="${CSS.escape(id)}"]`)!;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
  view.isAdvanced = false;
  turnTo('/people');
  personCategories.list = [];
  personCategories.loaded = false;
  authManager.setUser(userAdminFactory.build());
  sdkMock.getAllPets.mockResolvedValue([rex]);
  sdkMock.getPetCandidates.mockResolvedValue({ candidates: [], recognitionAvailable: false } as never);
});

describe('People and Pets in Frameleaf 2.0', () => {
  it('is narrowed by the top bar’s search box, says so, and can be cleared (FL-2499)', async () => {
    const { unmount } = render(PeoplePage, { page: tools([person('Ada'), person('Bo')]) });
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(screen.queryByRole('searchbox')).toBeNull();

    pageFinder.current!.text = 'ad';
    await waitFor(() => expect(cards()).toEqual(['Ada']));
    const [found, ...others] = pageFinder.current!.found;
    expect(others).toEqual([]);
    found.run();
    expect(goto).toHaveBeenCalledWith(expect.stringContaining('/people/Ada'));

    await fireEvent.click(screen.getByRole('button', { name: /frameleaf_search_clear: ad/ }));
    await waitFor(() => expect(cards()).toHaveLength(3));
    unmount();
    expect(pageFinder.current).toBeUndefined();
  });

  it('has Edit categories on the page in Advanced, and New pet under the pets (FL-2499)', async () => {
    view.isAdvanced = true;
    turnTo('/people?show=pets');
    const page = tools([person('Ada')]);
    render(PeoplePage, { page });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_person_categories_edit' }));
    expect(page.editCategories).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'frameleaf_pets_create' })).toBeInTheDocument();
  });

  it('shows people and pets together, and hidden people only when asked', async () => {
    const page = tools([person('Ada', { assetCount: 9 }), person('Bo', { isHidden: true })]);
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toEqual(['Ada', 'pet:r']));

    page.showHidden = true;
    await waitFor(() => expect(cards()).toContain('Bo'));
  });

  it('keeps people without a name under their own heading', async () => {
    render(PeoplePage, { page: tools([person('Ada'), person('x', { name: '' })]) });
    const section = (await screen.findByText('frameleaf_people_who_is_this')).closest('section')!;
    expect(within(section).getByText('add_a_name')).toBeInTheDocument();
  });

  it('opens the menu on a right-click, with what can be done with that person', async () => {
    const ada = person('Ada');
    const page = tools([ada]);
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toContain('Ada'));

    await fireEvent.contextMenu(card('Ada'), { clientX: 20, clientY: 20 });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'frameleaf_people_merge_into' }));
    expect(page.mergeInto).toHaveBeenCalledWith(ada);
  });

  it('hides people and pets chosen together, with one Undo', async () => {
    const page = tools([person('Ada')]);
    sdkMock.updatePet.mockResolvedValue({ ...rex, isHidden: true });
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toHaveLength(2));

    await fireEvent.click(within(card('Ada')).getByRole('checkbox'));
    await fireEvent.click(within(card('pet:r')).getByRole('checkbox'));
    expect(page.checkedIds).toEqual(['Ada', 'pet:r']);
    // merging and categories are for people alone
    expect(screen.getByRole('button', { name: 'frameleaf_people_merge_selected' })).toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_hide_selected' }));
    await waitFor(() => expect(toastUndo).toHaveBeenCalledOnce());
    expect(page.saveHidden).toHaveBeenCalledWith(['Ada'], true);
    expect(sdkMock.updatePet).toHaveBeenCalledWith({ id: 'r', petUpdateDto: { isHidden: true } });
  });

  it('merges two chosen pets, one already picked to keep (FL-2513)', async () => {
    sdkMock.getAllPets.mockResolvedValue([rex, { ...rex, id: 'm', name: 'Milo' }]);
    const page = tools([person('Ada')]);
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toHaveLength(3));
    const merge = () => screen.getByRole('button', { name: 'frameleaf_people_merge_selected' });

    await fireEvent.click(within(card('pet:r')).getByRole('checkbox'));
    expect(merge()).toBeDisabled();
    await fireEvent.click(within(card('pet:m')).getByRole('checkbox'));
    await fireEvent.click(merge());

    expect(page.askAbout).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: 'frameleaf_pets_merge_into', hidden: true });
    expect(dialog.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
  });

  it('offers Undo after deleting a pet', async () => {
    render(PeoplePage, { page: tools([]) });
    await waitFor(() => expect(cards()).toEqual(['pet:r']));

    await fireEvent.contextMenu(card('pet:r'), { clientX: 20, clientY: 20 });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'frameleaf_pets_delete' }));
    await waitFor(() => expect(toastUndo).toHaveBeenCalledOnce());
    await vi.mocked(toastUndo).mock.calls[0][1]();
    // the change this very request made
    const { changeId } = sdkMock.deletePet.mock.calls[0][0];
    expect(changeId).toBeTruthy();
    expect(sdkMock.undoPetChange).toHaveBeenCalledWith({ id: changeId });
  });

  it('keeps the tab in the address, and follows a link to another one while it is open', async () => {
    render(PeoplePage, { page: tools([person('Ada')]) });
    await waitFor(() => expect(cards()).toEqual(['Ada', 'pet:r']));

    turnTo('/people?show=pets');
    await waitFor(() => expect(cards()).toEqual(['pet:r']));
    expect(screen.getByRole('tab', { name: 'frameleaf_pets_title' })).toHaveAttribute('aria-selected', 'true');

    await fireEvent.click(screen.getByRole('tab', { name: 'all' }));
    await waitFor(() => expect(cards()).toEqual(['Ada', 'pet:r']));
    expect(goto).toHaveBeenLastCalledWith(new URL('http://localhost/people'), { replaceState: true, reset: false });
  });

  it('hides once, and keeps whoever could not be hidden or was chosen meanwhile', async () => {
    const answer = deferredPromise<{ updated: string[]; failed: number }>();
    const saveHidden = vi.fn(() => answer.promise);
    const page = tools([person('Ada'), person('Bo'), person('Cy')], { saveHidden });
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toHaveLength(4));
    const tick = (id: string) => fireEvent.click(within(card(id)).getByRole('checkbox'));
    await tick('Ada');
    await tick('Bo');

    const hide = screen.getByRole('button', { name: 'frameleaf_people_hide_selected' });
    await fireEvent.click(hide);
    await fireEvent.click(hide);
    expect(saveHidden).toHaveBeenCalledOnce();
    await tick('Cy');
    answer.resolve({ updated: ['Ada'], failed: 1 });
    await waitFor(() => expect(page.checkedIds).toEqual(['Bo', 'Cy']));
    expect(page.exitSelection).not.toHaveBeenCalled();
  });

  it('selects everybody once everybody has loaded', async () => {
    const page = tools([person('Ada')], { hasNextPage: true, selecting: true });
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toContain('Ada'));

    await fireEvent.click(screen.getByRole('button', { name: 'select_all' }));
    expect(page.checkedIds).toEqual([]);
    expect(page.loadNextPage).toHaveBeenCalled();
    page.people = [person('Ada'), person('Zoe')];
    page.hasNextPage = false;
    await waitFor(() => expect(new Set(page.checkedIds)).toEqual(new Set(['Ada', 'Zoe', 'pet:r'])));
  });

  it('selects every unnamed person it counted, whatever category was open', async () => {
    personCategories.list = [{ id: 'family', name: 'Family' }] as never;
    turnTo('/people?category=family');
    const page = tools([person('Ada', { categoryIds: ['family'] }), person('x', { name: '' })]);
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toEqual(['Ada']));

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_more_label' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'frameleaf_people_select_unnamed' }));
    await waitFor(() => expect(cards()).toContain('x'));
    expect(page.checkedIds).toEqual(['x']);
    expect(screen.getByRole('button', { name: 'frameleaf_people_set_category' })).toBeEnabled();
  });

  it('says why nobody was found, also with a pet on the page', async () => {
    render(PeoplePage, { page: tools([], { empty: nobody }) });
    await waitFor(() => expect(cards()).toEqual(['pet:r']));
    expect(screen.getByText('nobody found')).toBeInTheDocument();
  });

  it('asks for more people when large portraits are all there is to show', async () => {
    sdkMock.getAllPets.mockResolvedValue([]);
    const page = tools(
      ['Ada', 'Bo', 'Cy', 'Di'].map((id) => person(id, { thumbnailPath: '/face', assetCount: 9 })),
      { hasNextPage: true },
    );
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toHaveLength(4));
    expect(document.querySelector('.fl2-pp-tile')).toBeNull();
    expect(page.loadNextPage).toHaveBeenCalled();
  });

  it('shows a pet again whose deletion was undone from another page', async () => {
    sdkMock.getAllPets.mockResolvedValue([]);
    render(PeoplePage, { page: tools([person('Ada')]) });
    await waitFor(() => expect(cards()).toEqual(['Ada']));

    sdkMock.getAllPets.mockResolvedValue([rex]);
    eventManager.emit('PetsChange', { photos: true });
    await waitFor(() => expect(cards()).toEqual(['Ada', 'pet:r']));
  });

  it('asks nothing more about somebody merged away from Info', async () => {
    view.isAdvanced = true;
    const page = tools([person('Ada'), person('Bo')]);
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toHaveLength(3));
    await fireEvent.contextMenu(card('Ada'), { clientX: 20, clientY: 20 });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'info' }));
    await waitFor(() => expect(info.onMergedAway).toBeDefined());
    info.onMergedAway!('Bo');
    expect(page.mergedAway).toHaveBeenCalledWith('Ada');
  });

  it('opens somebody pressed twice, also when Info has moved a button under the pointer', async () => {
    view.isAdvanced = true;
    render(PeoplePage, { page: tools([person('Ada')]) });
    await waitFor(() => expect(cards()).toContain('Ada'));
    await fireEvent.click(within(card('Ada')).getByRole('link'), { detail: 1 });
    expect(goto).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'close' }), { detail: 2 });
    expect(goto).toHaveBeenCalledWith(expect.stringContaining('/people/Ada'));
    expect(screen.getByRole('button', { name: 'close' })).toBeInTheDocument();
  });

  it('keeps what changed while categories were saved, and the dialog opened since', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    personCategories.list = [{ id: 'family', name: 'Family' }] as never;
    personCategories.loaded = true;
    const saved = deferredPromise<{ categoryIds: string[] }>();
    sdkMock.setPersonCategories.mockReturnValue(saved.promise as never);
    const page = tools([person('Ada'), person('Bo')]);
    render(PeoplePage, { page });
    await waitFor(() => expect(cards()).toHaveLength(3));
    const openFor = async (id: string) => {
      await fireEvent.contextMenu(card(id), { clientX: 20, clientY: 20 });
      await fireEvent.click(await screen.findByRole('menuitem', { name: /categor/i }));
    };
    const button = (name: string) => screen.getByRole('button', { name, hidden: true });
    await openFor('Ada');
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Family', hidden: true }));
    await fireEvent.click(button('save'));
    await fireEvent.click(button('cancel'));
    await openFor('Bo');
    await waitFor(() => expect(button('save')).toBeDisabled());

    page.people = page.people.map((item) => (item.id === 'Ada' ? { ...item, isFavorite: true } : item));
    saved.resolve({ categoryIds: ['family'] });
    await waitFor(() =>
      expect(page.changed).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'Ada', isFavorite: true, categoryIds: ['family'] }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(button('save').closest('dialog')!.open).toBe(true);
  });
});
