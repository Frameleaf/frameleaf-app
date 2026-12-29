import type { PetResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { invalidateAll } from '$app/navigation';
import en from '$i18n/en.json';
import { look } from '$lib/frameleaf/look.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import type { PageData } from './$types';
import PetPage from './+page.svelte';

const callbacks = vi.hoisted(() => ({
  decisions: undefined as { onChanged: () => void } | undefined,
  mounts: 0,
}));
vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => import('@test-data/mocks/UserPageLayout.mock.svelte'),
);
vi.mock('$lib/components/frameleaf/LibraryView.svelte', async () => ({
  default: (await import('@test-data/frameleaf/LibraryViewStub.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/pets/PetDecisions.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof callbacks.decisions>) => {
    callbacks.decisions = props;
    callbacks.mounts++;
  },
}));
vi.mock('$lib/components/frameleaf/pets/PetThumbnail.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/timeline/TimelineAssetViewer.svelte', async () => ({
  default: (await import('@test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('$app/navigation', async (original) => ({ ...(await original<object>()), invalidateAll: vi.fn() }));

const pet = {
  id: 'pet-1',
  name: 'Rex',
  species: 'dog',
  birthDate: null,
  featuredAssetId: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  assetCount: 3,
  isHidden: false,
} as unknown as PetResponseDto;

beforeAll(() => addMessages('dev', en));

it('shows the pet’s photos in the Library view, scoped to the pet on the timeline', () => {
  render(PetPage, { data: { pet, meta: { title: 'Rex' } } as unknown as PageData });

  expect(screen.getByRole('heading', { level: 1, name: 'Rex' })).toBeInTheDocument();
  expect(JSON.parse(screen.getByTestId('library-options').textContent!)).toEqual({
    visibility: 'timeline',
    petId: 'pet-1',
  });
  expect(screen.getByRole('link', { name: en.frameleaf_pet_photos_back })).toHaveAttribute('href', '/pets');
});

it('reads the photos again when a decision about the pet changes', async () => {
  render(PetPage, { data: { pet, meta: { title: 'Rex' } } as unknown as PageData });
  const before = callbacks.mounts;

  callbacks.decisions!.onChanged();

  await waitFor(() => expect(callbacks.mounts).toBe(before + 1));
});

// FL-2486
it('stays on the answers in 2.0 when the same pet is read again, as after an Undo', async () => {
  const isV2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
  const data = (change: object = {}) => ({ pet: { ...pet, ...change }, meta: { title: 'Rex' } }) as unknown as PageData;
  const view = render(PetPage, { data: data() });
  const tab = (name: string) => screen.findByRole('tab', { name });
  await fireEvent.click(await tab(en.frameleaf_pets_tab_answers));
  expect(await tab(en.frameleaf_pets_tab_answers)).toHaveAttribute('aria-selected', 'true');

  eventManager.emit('PetsChange', {});
  await waitFor(() => expect(invalidateAll).toHaveBeenCalled());
  await view.rerender({ data: data({ isFavorite: true }) });
  expect(await tab(en.frameleaf_pets_tab_answers)).toHaveAttribute('aria-selected', 'true');

  await view.rerender({ data: data({ id: 'pet-2' }) });
  await waitFor(async () => expect(await tab(en.photos)).toHaveAttribute('aria-selected', 'true'));
  isV2.mockRestore();
});

it('leaves the name of a pet out of a download once the pet is hidden', async () => {
  const data = (change: object = {}) => ({ pet: { ...pet, ...change }, meta: { title: 'Rex' } }) as unknown as PageData;
  const view = render(PetPage, { data: data() });
  expect(screen.getByTestId('library-options').dataset.downloadName).toContain('Rex');

  await view.rerender({ data: data({ isHidden: true }) });
  expect(screen.getByTestId('library-options').dataset.downloadName).not.toContain('Rex');
});
