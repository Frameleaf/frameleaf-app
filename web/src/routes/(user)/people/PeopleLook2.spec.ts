import type { PeopleListItemDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import { turnTo } from '@test-data/mocks/address.svelte';
import PeoplePage from './+page.svelte';

const dialog = vi.hoisted(() => ({
  props: undefined as { people: PeopleListItemDto[]; onHide: () => void } | undefined,
}));
vi.mock('$app/state', async () => import('@test-data/mocks/address.svelte'));
vi.mock('$app/navigation', async () => ({
  goto: (await import('@test-data/mocks/address.svelte')).turnTo,
  afterNavigate: vi.fn(),
  invalidateAll: vi.fn(),
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { facialRecognition: true } },
}));
vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => import('@test-data/mocks/UserPageLayout.mock.svelte'),
);
vi.mock('$lib/components/frameleaf/people/MergeSelectedDialog.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof dialog.props>) => {
    dialog.props = props;
  },
}));

// FL-2486: what is chosen on one tab and out of sight on the next is not what the dialog was about.
it('hides exactly the people the merge dialog showed', async () => {
  vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock());
  vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
  vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(true);
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences(preferencesFactory.build({ people: { enabled: true } }));
  turnTo('/people');
  const people = [
    ['ada', 'Ada'],
    ['bo', 'Bo'],
    ['x', ''],
  ].map(([id, name]) => peopleListItemFactory.build({ id, name, isHidden: false, categoryIds: [] }));
  sdkMock.getAllPets.mockResolvedValue([]);
  sdkMock.getPetCandidates.mockResolvedValue({ candidates: [], recognitionAvailable: false } as never);
  sdkMock.getMergeSuggestions.mockResolvedValue({ suggestions: [] });
  sdkMock.getSplitSuggestions.mockResolvedValue({ suggestions: [] });
  sdkMock.updatePeople.mockImplementation(({ peopleUpdateDto }) =>
    Promise.resolve(peopleUpdateDto.people.map(({ id }) => ({ id, success: true }))),
  );
  render(PeoplePage, {
    data: {
      error: undefined,
      meta: { title: 'People' },
      asset: undefined,
      people: { people, total: 3, hidden: 0, hasNextPage: false },
    },
  });
  await screen.findByRole('tab', { name: 'all' }, { timeout: 5000 });
  for (const { id } of people) {
    const row = document.querySelector<HTMLElement>(`[data-people-id="${CSS.escape(id)}"]`)!;
    await fireEvent.click(within(row).getByRole('checkbox'));
  }
  await fireEvent.click(screen.getByRole('tab', { name: 'frameleaf_people_filter_named' }));
  await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_people_merge_selected' }));
  await waitFor(() => expect(dialog.props?.people).toHaveLength(2));

  dialog.props!.onHide();
  await waitFor(() => expect(sdkMock.updatePeople).toHaveBeenCalledOnce());
  expect(
    new Set(sdkMock.updatePeople.mock.calls[0][0].peopleUpdateDto.people.map(({ id }: { id: string }) => id)),
  ).toEqual(new Set(['ada', 'bo']));
}, 15_000);
