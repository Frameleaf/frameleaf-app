import type { PeopleListItemDto } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { personCategories } from '$lib/frameleaf/person-categories.svelte';
import { deferredPromise } from '@test-data/deferred';
import { peopleListItemFactory } from '@test-data/factories/person-factory';
import PersonCategoriesDialog from './PersonCategoriesDialog.svelte';

afterEach(() => (personCategories.list = []));

// FL-2486: people are saved one after the other; all of them get what was chosen when Save was pressed.
it('gives everybody the categories chosen when Save was pressed', async () => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  personCategories.list = [
    { id: 'family', name: 'Family' },
    { id: 'work', name: 'Work' },
  ] as never;
  const people = ['ada', 'bo'].map((id) => peopleListItemFactory.build({ id, name: id, categoryIds: [] }));
  const saved = deferredPromise<boolean>();
  const onSave = vi.fn((_: (person: PeopleListItemDto) => string[]) => saved.promise);
  render(PersonCategoriesDialog, { people, open: true, onEdit: vi.fn(), onSave });
  const box = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name, hidden: true });

  await fireEvent.click(box('Family'));
  await fireEvent.click(screen.getByRole('button', { name: 'save', hidden: true }));
  const categoriesOf = onSave.mock.calls[0][0];
  expect(categoriesOf(people[0])).toEqual(['family']);
  expect(box('Work')).toBeDisabled();
  await fireEvent.change(box('Work'), { target: { checked: true } });
  expect(categoriesOf(people[1])).toEqual(['family']);
  saved.resolve(false);
});
