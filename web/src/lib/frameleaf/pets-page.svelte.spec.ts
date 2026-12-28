import type { PetResponseDto } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { PetsPage } from '$lib/frameleaf/pets-page.svelte';
import { toastUndo } from '$lib/frameleaf/toast';
import { handleError } from '$lib/utils/handle-error';
import { deferredPromise } from '@test-data/deferred';

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: () => Promise.resolve(true) }));
vi.mock('$lib/frameleaf/toast', () => ({ toastUndo: vi.fn(), toastAction: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

// FL-2486: the change is made once the server says so; a list that cannot be read again is another matter.
it('offers Undo for a merge or a delete whose lists cannot be read again', async () => {
  const [rex, bo] = [
    { id: 'rex', name: 'Rex' },
    { id: 'bo', name: 'Bo' },
  ] as PetResponseDto[];
  sdkMock.getAllPets.mockRejectedValue(new Error('offline'));
  sdkMock.getPetCandidates.mockRejectedValue(new Error('offline'));
  let store!: PetsPage;
  const stop = $effect.root(() => {
    store = new PetsPage([rex, bo]);
  });

  await expect(store.merge(rex, bo)).resolves.toBe(true);
  expect(toastUndo).toHaveBeenCalledOnce();
  expect(store.pets).toEqual([bo]);
  await vi.waitFor(() => expect(handleError).toHaveBeenCalledWith(expect.any(Error), 'errors.something_went_wrong'));

  await store.remove(bo);
  expect(toastUndo).toHaveBeenCalledTimes(2);
  expect(store.pets).toEqual([]);
  await vi.mocked(toastUndo).mock.calls[1][1]();
  expect(handleError).toHaveBeenCalledTimes(3);
  expect(vi.mocked(handleError).mock.calls.every(([, message]) => message === 'errors.something_went_wrong')).toBe(
    true,
  );
  stop();
});

it('keeps the newest list when an older answer arrives late', async () => {
  const slow = deferredPromise<PetResponseDto[]>();
  sdkMock.getAllPets.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([{ id: 'new' } as PetResponseDto]);
  let store!: PetsPage;
  const stop = $effect.root(() => {
    store = new PetsPage([]);
  });
  const first = store.refreshPets();
  await store.refreshPets();
  slow.resolve([]);
  await first;
  expect(store.pets).toEqual([{ id: 'new' }]);
  stop();
});
