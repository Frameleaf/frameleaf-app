import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { personResets } from '$lib/frameleaf/person-resets.svelte';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import ManagePeople, { type ManagePeopleTools } from './ManagePeople.svelte';

const nothing = createRawSnippet(() => ({ render: () => '<span></span>' }));
const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada', isHidden: false, assetCount: 1 });
const bo = peopleListItemFactory.build({ id: 'bo', name: 'Bo', isHidden: true, assetCount: 9 });
const tools = (change: Partial<ManagePeopleTools> = {}): ManagePeopleTools => ({
  rows: [ada, bo],
  total: 2,
  filters: [{ id: 'all', label: 'All', count: 2 }],
  filter: 'all',
  search: '',
  sort: 'count',
  loading: false,
  busy: false,
  chosen: [],
  allPicked: false,
  chosenHidden: false,
  isPicked: () => false,
  pick: vi.fn(),
  pickAll: vi.fn(),
  clear: vi.fn(),
  setHidden: vi.fn(),
  openDialog: vi.fn(),
  undoLast: vi.fn(),
  dismissLast: vi.fn(),
  notices: nothing,
  empty: nothing,
  ...change,
});
const row = (id: string) => within(document.querySelector<HTMLElement>(`[data-people-id="${CSS.escape(id)}"]`)!);

describe('Manage People in Frameleaf 2.0', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
    vi.spyOn(personResets, 'merged').mockImplementation((id) => (id === 'ada' ? 3 : 0));
  });
  afterEach(() => vi.restoreAllMocks());

  it('hides, shows and undoes merges from the row', async () => {
    const page = tools();
    render(ManagePeople, { page });

    await fireEvent.click(row('bo').getByRole('switch'));
    expect(page.setHidden).toHaveBeenCalledWith([bo], false);
    await fireEvent.click(row('ada').getByRole('button', { name: /reset_merges/ }));
    expect(page.openDialog).toHaveBeenCalledWith('reset', [ada]);
    expect(row('bo').queryByRole('button', { name: /reset_merges/ })).toBeNull();
  });

  it('merges and resets everybody chosen, and offers Undo for the last change', async () => {
    const page = tools({ chosen: [ada, bo] });
    const view = render(ManagePeople, { page });
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_merge_selected' }));
    expect(page.openDialog).toHaveBeenCalledWith('merge', [ada, bo]);
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_reset' }));
    expect(page.openDialog).toHaveBeenCalledWith('reset', [ada, bo]);

    const done = tools({ last: { message: 'Ada is hidden.', undo: {} } });
    await view.rerender({ page: done });
    await fireEvent.click(screen.getByRole('button', { name: 'undo' }));
    expect(done.undoLast).toHaveBeenCalledOnce();
  });

  it('has the sort menu, and selects everybody only once they have loaded', async () => {
    const page = tools({ loading: true });
    const view = render(ManagePeople, { page });
    expect(screen.getByRole('checkbox', { name: /select_all|select_every/ })).toBeDisabled();
    await view.rerender({ page: tools() });
    expect(screen.getByRole('checkbox', { name: /select_all|select_every/ })).toBeEnabled();
    expect(document.querySelector('.fl2-pp-tools [aria-haspopup="menu"]')).not.toBeNull();
  });
});
