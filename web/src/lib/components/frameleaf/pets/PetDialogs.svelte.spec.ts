import { PetSpecies, type PetResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import PetDialogs from '$lib/components/frameleaf/pets/PetDialogs.svelte';
import { PetsPage } from '$lib/frameleaf/pets-page.svelte';
import { deferredPromise } from '@test-data/deferred';

// FL-2486: the dialogs of a pet do not reach into each other.
const cat = { id: 'cat', name: 'Milo', species: PetSpecies.Cat, birthDate: '2020-02-29' } as PetResponseDto;
let page: PetsPage;
let stop: () => void;

const species = () => screen.getByLabelText<HTMLSelectElement>('frameleaf_pets_species');
const birthday = () => screen.getByLabelText<HTMLInputElement>('frameleaf_pets_birthday');
const name = () => screen.getByLabelText<HTMLInputElement>('frameleaf_pets_name');
const ask = (dialog: Parameters<PetsPage['ask']>[0]) => {
  page.ask(dialog);
  flushSync();
};
const submit = () => fireEvent.submit(document.querySelector('form.form')!);

beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  stop = $effect.root(() => {
    page = new PetsPage([cat]);
  });
  render(PetDialogs, { page });
});
afterEach(() => stop());

it('keeps what was typed for a new pet apart from the details of another one', async () => {
  ask({ type: 'create' });
  await fireEvent.input(name(), { target: { value: 'Rex' } });
  ask({ type: 'details', pet: cat });
  expect(species().value).toBe(PetSpecies.Cat);
  expect(birthday().value).toBe('2020-02-29');

  ask({ type: 'create' });
  expect(name().value).toBe('Rex');
  expect(species().value).toBe(PetSpecies.Dog);
  expect(birthday().value).toBe('');
});

it('closes only the dialog whose save finished, and starts the next new pet blank', async () => {
  const created = deferredPromise<PetResponseDto>();
  sdkMock.createPet.mockReturnValue(created.promise);
  ask({ type: 'create' });
  await fireEvent.input(name(), { target: { value: 'Rex' } });
  await submit();
  ask({ type: 'details', pet: cat });
  await fireEvent.input(birthday(), { target: { value: '2021-01-01' } });

  created.resolve({ ...cat, id: 'rex', name: 'Rex' });
  await waitFor(() => expect(page.pets).toHaveLength(2));
  flushSync();
  expect(page.dialogOpen).toBe(true);
  expect(birthday().value).toBe('2021-01-01');

  ask({ type: 'create' });
  expect(name().value).toBe('');
  sdkMock.createPet.mockResolvedValue({ ...cat, id: 'luna', name: 'Luna' });
  await submit();
  await waitFor(() => expect(page.dialogOpen).toBe(false));
});
