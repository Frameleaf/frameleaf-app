import type { PersonResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { personRow } from '$lib/frameleaf/people-rows';
import { deferredPromise } from '@test-data/deferred';
import { peopleListItemFactory, personFactory } from '@test-data/factories/person-factory';
import PeopleInfo from './PeopleInfo.svelte';

const hero = vi.hoisted(() => ({
  props: undefined as { person: PersonResponseDto; onPersonChange: (person: PersonResponseDto) => void } | undefined,
}));
vi.mock('$lib/components/frameleaf/people/PersonHero.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof hero.props>) => {
    hero.props = props;
  },
}));
vi.mock('$lib/components/frameleaf/people/PersonAbout.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/people/FamilySection.svelte', () => ({ default: () => {} }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: {} } }));

// FL-2486: a slow answer never replaces a newer one, nor a change made here.
it('keeps the newest answer and the newest edit when an older answer arrives late', async () => {
  const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada', updatedAt: '2026-01-01T00:00:00Z' });
  const answer = (name: string) => personFactory.build({ id: 'ada', name });
  const [first, third] = [deferredPromise<PersonResponseDto>(), deferredPromise<PersonResponseDto>()];
  sdkMock.getPersonStatistics.mockResolvedValue({ assets: 1, photos: 1, videos: 0 } as never);
  sdkMock.getPerson
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(answer('Second'))
    .mockReturnValueOnce(third.promise);
  const props = { pets: {} as never, onPersonChange: vi.fn(), onMergedAway: vi.fn() };
  const view = render(PeopleInfo, { row: personRow(ada), ...props });
  await view.rerender({ row: personRow({ ...ada, updatedAt: '2026-01-02T00:00:00Z' }) });
  await waitFor(() => expect(hero.props?.person.name).toBe('Second'));

  first.resolve(answer('First'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(hero.props?.person.name).toBe('Second');

  await view.rerender({ row: personRow({ ...ada, updatedAt: '2026-01-03T00:00:00Z' }) });
  hero.props!.onPersonChange(answer('Edited'));
  third.resolve(answer('Third'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(hero.props?.person.name).toBe('Edited');
});

it('says that somebody could not be read, and tries again', async () => {
  const ada = peopleListItemFactory.build({ id: 'ada', name: 'Ada' });
  hero.props = undefined;
  sdkMock.getPerson.mockResolvedValue(personFactory.build({ id: 'ada', name: 'Ada' }));
  sdkMock.getPersonStatistics.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ assets: 1 } as never);
  render(PeopleInfo, { row: personRow(ada), pets: {} as never, onPersonChange: vi.fn(), onMergedAway: vi.fn() });

  const error = await screen.findByTestId('frameleaf-inline-error');
  await fireEvent.click(within(error).getByRole('button'));
  await waitFor(() => expect(hero.props?.person.name).toBe('Ada'));
  expect(screen.queryByTestId('frameleaf-inline-error')).toBeNull();
});
