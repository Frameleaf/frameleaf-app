import { PersonResetMode, PersonResetStatus, type PeopleListItemDto, type PersonResetDto } from '@frameleaf/sdk';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import type Page from './+page.svelte';
import Wrapper from './ManagePeople.test-wrapper.svelte';

vi.mock(import('$lib/managers/feature-flags-manager.svelte'), () => ({
  featureFlagsManager: { init: vi.fn(), loadFeatureFlags: vi.fn(), value: { facialRecognition: true } } as never,
}));
vi.mock('$lib/components/layouts/UserPageLayout.svelte', () => import('@test-data/mocks/UserPageLayout.mock.svelte'));

const person = (id: string, name: string, assetCount: number, isHidden = false) =>
  peopleListItemFactory.build({ id, name, assetCount, isHidden });
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const page = (people: PeopleListItemDto[], hasNextPage = false) => ({
  people,
  total: people.length,
  hidden: people.filter(({ isHidden }) => isHidden).length,
  hasNextPage,
});
const renderPage = (people: PeopleListItemDto[], hasNextPage = false) =>
  render(Wrapper, {
    data: { people: page(people, hasNextPage), meta: { title: '' } } as ComponentProps<typeof Page>['data'],
  });
const reset = (overrides: Partial<PersonResetDto> = {}): PersonResetDto => ({
  id: 'reset',
  personId: 'a',
  mode: PersonResetMode.Merges,
  status: PersonResetStatus.Running,
  total: 1,
  done: 0,
  skipped: 0,
  createdAt: daysAgo(0),
  ...overrides,
});
const overview = (merged: Array<[string, number]> = [], resets: PersonResetDto[] = []) => ({
  mergeLimit: 20,
  merged: merged.map(([personId, count]) => ({ personId, count, needsCheck: count > 20 })),
  resets,
});

const names = () => screen.queryAllByRole('link').map((link) => link.querySelector('.pm-name')?.textContent);
const box = (index: number) => screen.getAllByRole('checkbox', { name: 'frameleaf_people_select_person' })[index];
const button = (name: string) => screen.getByRole('button', { name });

describe('Manage people (FL-2385)', () => {
  const alex = person('a', 'Alex', 30);
  const bruno = person('b', 'Bruno', 20);
  const unnamed = person('c', '', 10, true);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
    localStorage.clear();
    sdkMock.getPersonResets.mockResolvedValue(overview());
    sdkMock.getPersonMergeDays.mockResolvedValue({ days: [] });
    sdkMock.getPerson.mockResolvedValue(alex);
    sdkMock.getAllPeople.mockResolvedValue(page([alex, bruno, unnamed]));
  });

  it('loads everyone, and offers to try again when that fails', async () => {
    sdkMock.getAllPeople.mockReset();
    sdkMock.getAllPeople
      .mockResolvedValueOnce(page([bruno], true))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([alex, bruno, unnamed]));
    renderPage([alex], true);
    expect(screen.getByRole('checkbox', { name: 'frameleaf_people_select_everyone' })).toBeDisabled();
    await screen.findByRole('alert');
    expect(sdkMock.getAllPeople.mock.calls.map(([query]) => query?.page)).toEqual([2, 3]);
    await userEvent.click(button('retry'));
    await waitFor(() => expect(names()).toEqual(['Alex', 'Bruno', 'unnamed_person']));
  });

  it('acts only on the people the filter shows', async () => {
    renderPage([alex, bruno, unnamed]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_people_select_everyone' }));
    await userEvent.click(screen.getByRole('button', { name: /filter_named/ }));
    expect(names()).toEqual(['Alex', 'Bruno']);
    sdkMock.updatePeople.mockResolvedValue([
      { id: 'a', success: true },
      { id: 'b', success: true },
    ]);
    await userEvent.click(button('frameleaf_people_hide'));
    expect(sdkMock.updatePeople).toHaveBeenCalledWith({
      peopleUpdateDto: {
        people: [
          { id: 'a', isHidden: true },
          { id: 'b', isHidden: true },
        ],
      },
    });
  });

  it('selects a range with Shift', async () => {
    renderPage([alex, bruno, unnamed]);
    const actor = userEvent.setup();
    await actor.click(box(0));
    await actor.keyboard('{Shift>}');
    await actor.click(box(2));
    await actor.keyboard('{/Shift}');
    expect(screen.getAllByRole('checkbox').filter((element) => (element as HTMLInputElement).checked)).toHaveLength(4);
  });

  it('hides at once, and Undo shows them again', async () => {
    sdkMock.updatePeople.mockResolvedValue([{ id: 'a', success: true }]);
    renderPage([alex, bruno]);
    const eye = screen.getAllByRole('button', { name: 'frameleaf_people_show_person' })[0];
    await userEvent.click(eye);
    await waitFor(() => expect(eye).toHaveAttribute('aria-pressed', 'false'));
    await userEvent.click(button('undo'));
    await waitFor(() => expect(eye).toHaveAttribute('aria-pressed', 'true'));
    expect(sdkMock.updatePeople).toHaveBeenLastCalledWith({
      peopleUpdateDto: { people: [{ id: 'a', isHidden: false }] },
    });
  });

  it('keeps someone hidden when the rest of the list arrives later', async () => {
    let arrive!: (rest: ReturnType<typeof page>) => void;
    sdkMock.getAllPeople.mockReset();
    sdkMock.getAllPeople.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    sdkMock.updatePeople.mockResolvedValue([{ id: 'a', success: true }]);
    renderPage([alex], true);
    await userEvent.click(button('frameleaf_people_show_person'));
    arrive(page([bruno]));
    await waitFor(() => expect(names()).toEqual(['Alex', 'Bruno']));
    const [eye] = screen.getAllByRole('button', { name: 'frameleaf_people_show_person' });
    expect(eye).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps Undo for the people who could not be shown again', async () => {
    sdkMock.updatePeople.mockResolvedValueOnce([
      { id: 'a', success: true },
      { id: 'b', success: true },
    ]);
    renderPage([alex, bruno]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_people_select_everyone' }));
    await userEvent.click(button('frameleaf_people_hide'));
    sdkMock.updatePeople.mockResolvedValueOnce([
      { id: 'a', success: true },
      { id: 'b', success: false },
    ]);
    await userEvent.click(await screen.findByRole('button', { name: 'undo' }));
    sdkMock.updatePeople.mockResolvedValueOnce([{ id: 'b', success: true }]);
    await userEvent.click(button('undo'));
    expect(sdkMock.updatePeople).toHaveBeenLastCalledWith({
      peopleUpdateDto: { people: [{ id: 'b', isHidden: false }] },
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'undo' })).toBeNull());
  });

  it('keeps people ticked while others are being hidden', async () => {
    let save!: (results: Array<{ id: string; success: boolean }>) => void;
    sdkMock.updatePeople.mockReturnValue(new Promise((resolve) => (save = resolve)));
    renderPage([alex, bruno]);
    await userEvent.click(box(0));
    await userEvent.click(button('frameleaf_people_hide'));
    await userEvent.click(box(1));
    save([{ id: 'a', success: true }]);
    await waitFor(() => expect(box(0)).not.toBeChecked());
    expect(box(1)).toBeChecked();
  });

  it('starts people who do not look alike unticked, merges the rest, and undoes just that merge', async () => {
    sdkMock.getAlikePeople.mockResolvedValue({ pairs: [{ first: 'c', second: 'a' }] });
    sdkMock.mergePeople.mockResolvedValue([{ id: 'c', success: true }]);
    sdkMock.resetPeople.mockResolvedValue([reset()]);
    renderPage([alex, bruno, unnamed]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_people_select_everyone' }));
    await userEvent.click(button('frameleaf_people_merge_selected'));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('frameleaf_people_merge_unlike');
    expect(within(dialog).getByRole('checkbox', { name: /Bruno/ })).not.toBeChecked();
    await userEvent.click(within(dialog).getByRole('button', { name: 'frameleaf_people_merge_count_into' }));
    expect(sdkMock.mergePeople).toHaveBeenCalledWith({ mergePersonDto: { ids: ['a', 'c'] } });
    await userEvent.click(await screen.findByRole('button', { name: 'undo' }));
    expect(sdkMock.resetPeople).toHaveBeenCalledWith({
      personResetCreateDto: expect.objectContaining({ ids: ['a'], mode: PersonResetMode.Merges, mergedIds: ['c'] }),
    });
  });

  it('leaves a newer selection and its dialog alone when an earlier merge finishes', async () => {
    let finish!: (results: Array<{ id: string; success: boolean }>) => void;
    sdkMock.getAlikePeople.mockResolvedValue({ pairs: [{ first: 'a', second: 'b' }] });
    sdkMock.mergePeople.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const dana = person('d', 'Dana', 2);
    const eli = person('e', 'Eli', 1);
    sdkMock.getAllPeople.mockResolvedValue(page([alex, dana, eli]));
    renderPage([alex, bruno, dana, eli]);
    const tick = (name: string) => userEvent.click(box(names().indexOf(name)));
    await tick('Alex');
    await tick('Bruno');
    await userEvent.click(button('frameleaf_people_merge_selected'));
    const first = await screen.findByRole('dialog');
    await userEvent.click(await within(first).findByRole('button', { name: 'frameleaf_people_merge_count_into' }));
    await userEvent.click(within(first).getByRole('button', { name: 'cancel' }));
    await tick('Alex');
    await tick('Bruno');
    await tick('Dana');
    await tick('Eli');
    await userEvent.click(button('frameleaf_people_merge_selected'));
    await screen.findByRole('dialog');
    finish([{ id: 'b', success: true }]);
    await waitFor(() => expect(names()).not.toContain('Bruno'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(box(names().indexOf('Dana'))).toBeChecked();
    expect(box(names().indexOf('Eli'))).toBeChecked();
  });

  it('refuses to merge more than the limit, and hides them instead', async () => {
    const many = Array.from({ length: 21 }, (_, index) => person(`p${index}`, `P${index}`, 100 - index));
    sdkMock.updatePeople.mockResolvedValue(many.map(({ id }) => ({ id, success: true })));
    renderPage(many);
    await userEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_people_select_everyone' }));
    await userEvent.click(button('frameleaf_people_merge_selected'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /merge_count_into/ })).toBeNull();
    expect(sdkMock.getAlikePeople).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'frameleaf_people_merge_hide_instead' }));
    expect(sdkMock.updatePeople.mock.calls[0][0].peopleUpdateDto.people).toHaveLength(21);
    expect(sdkMock.mergePeople).not.toHaveBeenCalled();
  });

  it('asks for the faces to be checked once a person holds more than the limit', async () => {
    sdkMock.getPersonResets.mockResolvedValue(overview([['a', 20]]));
    sdkMock.getAlikePeople.mockResolvedValue({ pairs: [{ first: 'a', second: 'b' }] });
    sdkMock.mergePeople.mockResolvedValue([{ id: 'b', success: true }]);
    renderPage([alex, bruno]);
    await screen.findByText('frameleaf_people_merged_in');
    await userEvent.click(screen.getByRole('checkbox', { name: 'frameleaf_people_select_everyone' }));
    await userEvent.click(button('frameleaf_people_merge_selected'));
    const dialog = await screen.findByRole('dialog');
    const merge = await within(dialog).findByRole('button', { name: 'frameleaf_people_merge_count_into' });
    const sure = within(dialog).getByRole('checkbox', { name: 'frameleaf_people_merge_check_sure' });
    expect(merge).toBeDisabled();
    await userEvent.click(sure);
    // another choice of people asks again
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Bruno/ }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Bruno/ }));
    expect(merge).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'frameleaf_people_merge_check_sure' }));
    await userEvent.click(merge);
    expect(sdkMock.mergePeople).toHaveBeenCalledWith({ mergePersonDto: { ids: ['a', 'b'], confirmed: true } });
  });

  it('warns about a person with too many merged in, and resets the days ticked', async () => {
    sdkMock.getPersonResets.mockResolvedValue(overview([['a', 3010]]));
    sdkMock.getPerson.mockResolvedValue(alex);
    sdkMock.getPersonMergeDays.mockResolvedValue({
      days: [
        { day: '2026-12-21', count: 2988 },
        { day: '2026-11-12', count: 22 },
      ],
    });
    sdkMock.resetPeople.mockResolvedValue([reset({ id: 'accident', total: 2988 })]);
    renderPage([alex, bruno]);
    await screen.findByText('frameleaf_people_check_description_day');
    await userEvent.click(button('frameleaf_people_check_reset'));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: /Nov 12, 2026/ }));
    sdkMock.getPersonResets.mockResolvedValue(
      overview([['a', 3010]], [reset({ id: 'accident', total: 2988, done: 100 })]),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'frameleaf_people_reset_put_back' }));
    expect(sdkMock.resetPeople).toHaveBeenCalledWith({
      personResetCreateDto: expect.objectContaining({ ids: ['a'], days: ['2026-12-21'] }),
    });
    expect(await screen.findByText('frameleaf_people_reset_running_merges')).toBeInTheDocument();
  });

  it('re-reads the list when a reset finishes, and offers to undo it', async () => {
    sdkMock.getPersonResets.mockResolvedValueOnce(overview([], [reset({ id: 'finishing' })]));
    sdkMock.getPersonResets.mockResolvedValue(
      overview([], [reset({ id: 'finishing', status: PersonResetStatus.Done, done: 1 })]),
    );
    sdkMock.getPerson.mockResolvedValue(alex);
    sdkMock.undoPersonReset.mockResolvedValue(reset({ id: 'finishing', status: PersonResetStatus.Undoing }));
    renderPage([alex]);
    await screen.findByText('frameleaf_people_reset_running_merges');
    await screen.findByText('frameleaf_people_reset_done_merges', undefined, { timeout: 4000 });
    await waitFor(() => expect(names()).toEqual(['Alex', 'Bruno', 'unnamed_person']));
    await userEvent.click(button('frameleaf_people_reset_merge_again'));
    expect(sdkMock.undoPersonReset).toHaveBeenCalledWith({ id: 'finishing' });
  });

  it('gives resets made at different times their own notice and Undo', async () => {
    const done = { status: PersonResetStatus.Done, done: 1 };
    sdkMock.getPersonResets.mockResolvedValue(
      overview(
        [],
        [
          reset({ id: 'today', personId: 'b', createdAt: daysAgo(0), ...done }),
          reset({ id: 'yesterday', createdAt: daysAgo(1), ...done }),
        ],
      ),
    );
    sdkMock.undoPersonReset.mockResolvedValue(reset({ id: 'today', status: PersonResetStatus.Undoing }));
    renderPage([alex, bruno]);
    await userEvent.click(await screen.findByRole('button', { name: 'frameleaf_people_reset_merge_again' }));
    expect(sdkMock.undoPersonReset.mock.calls).toEqual([[{ id: 'today' }]]);
  });

  it.each(['restricted', 'account', 'logout'] as const)('shows nobody after %s', async (boundary) => {
    renderPage([alex, bruno]);
    expect(names()).toHaveLength(2);
    if (boundary === 'restricted') {
      eventManager.emit('SessionAccessChanged', { isElevated: false });
    } else if (boundary === 'logout') {
      eventManager.emit('AuthLogout');
    } else {
      eventManager.emit('AuthUserLoaded', userAdminFactory.build({ id: 'different-account' }));
    }
    await waitFor(() => expect(names()).toHaveLength(0));
    expect(screen.getByRole('status')).toHaveTextContent('frameleaf_people_access_changed');
  });

  it('says so when there is nobody to manage', () => {
    renderPage([]);
    expect(screen.getByTestId('frameleaf-empty-state')).toHaveTextContent('frameleaf_people_none_to_manage');
  });
});
