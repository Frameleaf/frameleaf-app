import type { PetResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import PeoplePage, { type PeoplePageTools } from './PeoplePage.svelte';

const view = vi.hoisted(() => ({ isV2: true, isAdvanced: false }));
vi.mock('$lib/frameleaf/look.svelte', () => ({ look: view }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/people') } }));
vi.mock('$lib/frameleaf/toast', () => ({ toastUndo: vi.fn(), toastAction: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: () => Promise.resolve(true) }));
vi.mock('$lib/components/frameleaf/wildlife/WildlifeChips.svelte', () => ({ default: () => {} }));

const nothing = createRawSnippet(() => ({ render: () => '<span></span>' }));
const person = (id: string, change: object = {}) =>
  peopleListItemFactory.build({ id, name: id, isHidden: false, isFavorite: false, categoryIds: [], ...change });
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
    reload: vi.fn(),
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
  authManager.setUser(userAdminFactory.build());
  sdkMock.getAllPets.mockResolvedValue([rex]);
  sdkMock.getPetCandidates.mockResolvedValue({ candidates: [], recognitionAvailable: false } as never);
});

describe('People and Pets in Frameleaf 2.0', () => {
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
});
