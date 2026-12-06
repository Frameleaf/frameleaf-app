import {
  createPersonCategory,
  deletePersonCategory,
  getPersonCategories,
  setPersonCategories,
  updatePersonCategory,
  type PersonCategoryResponseDto,
  type PersonResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import PersonCategories from '$lib/components/frameleaf/people/PersonCategories.svelte';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import {
  categoryColour,
  personCategories,
  refreshPersonCategories,
  saveCategoryEdits,
  withoutDeletedCategories,
} from '$lib/frameleaf/person-categories.svelte';
import { resetSessionCaches } from '$lib/frameleaf/session-cache';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { personFactory } from '@test-data/factories/person-factory';
import en from '../../../../../../i18n/en.json';

/** Categories on the person page (FL-874): owner-only, ticked one at a time, each saved at once. */
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getPersonCategories: vi.fn(),
  setPersonCategories: vi.fn(),
  createPersonCategory: vi.fn(),
  updatePersonCategory: vi.fn(),
  deletePersonCategory: vi.fn(),
}));

const category = (id: string, name: string, order: number, color: string | null = null): PersonCategoryResponseDto => ({
  id,
  name,
  color,
  order,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
});
const seeded = [category('family', 'Family', 0), category('friends', 'Friends', 1), category('work', 'Work', 2)];

const person = (categoryIds: string[] | undefined) =>
  ({ ...personFactory.build({ name: 'Jamie' }), categoryIds }) as PersonResponseDto;

describe('PersonCategories (FL-874)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionCaches();
    personCategories.list = [];
    personCategories.loaded = false;
    vi.mocked(getPersonCategories).mockResolvedValue(seeded);
  });

  it('shows nothing for a person whose categories the server does not send (a partner’s)', () => {
    render(PersonCategories, { person: person(undefined) });
    expect(screen.queryByText(en.frameleaf_person_categories_title)).not.toBeInTheDocument();
    expect(getPersonCategories).not.toHaveBeenCalled();
  });

  it('shows the person’s categories, or says there are none', async () => {
    const { unmount } = render(PersonCategories, { person: person(['friends']) });
    expect(await screen.findByText('Friends')).toBeInTheDocument();
    expect(screen.queryByText('Family')).not.toBeInTheDocument();
    unmount();

    render(PersonCategories, { person: person([]) });
    expect(screen.getByText(en.frameleaf_person_categories_none)).toBeInTheDocument();
  });

  it('saves a tick at once and tells the page', async () => {
    const current = person(['friends']);
    vi.mocked(setPersonCategories).mockResolvedValue({ categoryIds: ['friends', 'family'] });
    const onPersonChange = vi.fn();
    const { rerender } = render(PersonCategories, { person: current, onPersonChange });
    await screen.findByText('Friends');

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_choose }));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Family' }));

    expect(setPersonCategories).toHaveBeenCalledWith({
      id: current.id,
      personCategoriesSetDto: { categoryIds: ['friends', 'family'] },
    });
    await waitFor(() =>
      expect(onPersonChange).toHaveBeenCalledWith({ ...current, categoryIds: ['friends', 'family'] }),
    );

    // the page hands the saved person back: the ticks stay open for the next one
    await rerender({ person: { ...current, categoryIds: ['friends', 'family'] }, onPersonChange });
    expect(screen.getByRole('checkbox', { name: 'Family' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Work' })).not.toBeChecked();
  });

  it('says in place when a tick was not saved', async () => {
    vi.mocked(setPersonCategories).mockRejectedValue(new Error('offline'));
    render(PersonCategories, { person: person([]) });
    await waitFor(() => expect(personCategories.loaded).toBe(true));

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_choose }));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Work' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(en.frameleaf_person_categories_error);
    // nothing was saved, so the box shows what is saved again and stays open to retry
    expect(screen.getByRole('checkbox', { name: 'Work' })).not.toBeChecked();
  });

  it('reopened while the categories reload after an access change, shows nothing to edit until they arrive', async () => {
    render(PersonCategories, { person: person([]) });
    await waitFor(() => expect(personCategories.loaded).toBe(true));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_choose }));
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_edit_more }));
    expect(await screen.findByDisplayValue('Family')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.cancel }));

    let answer!: (list: PersonCategoryResponseDto[]) => void;
    vi.mocked(getPersonCategories).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    eventManager.emit('SessionLocked');
    resetSessionCaches();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_edit_more }));

    // the earlier opening's rows are gone, and nothing can be typed until the new list is read
    await waitFor(() => expect(getPersonCategories).toHaveBeenCalledTimes(2));
    expect(screen.queryByDisplayValue('Family')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: en.frameleaf_person_categories_new })).toBeDisabled();

    answer([category('school', 'School', 0)]);
    const school = await screen.findByDisplayValue('School');
    expect(school).toBeEnabled();
    expect(screen.queryByDisplayValue('Family')).not.toBeInTheDocument();
  });

  it('takes a deleted category out of the page’s filter', async () => {
    const before = librarySession.query;
    librarySession.setQuery({ ...before, filter: { ...before.filter, personCategoryIds: { any: ['family'] } } });
    try {
      render(PersonCategories, { person: person(['family']) });
      await waitFor(() => expect(personCategories.loaded).toBe(true));
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_choose }));
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_person_categories_edit_more }));
      await screen.findByDisplayValue('Family');
      await fireEvent.click(screen.getByRole('button', { name: 'Delete Family' }));
      vi.mocked(getPersonCategories).mockResolvedValue(seeded.slice(1));
      await fireEvent.click(screen.getByRole('button', { name: en.save }));

      await waitFor(() => expect(deletePersonCategory).toHaveBeenCalledWith({ id: 'family' }));
      await waitFor(() => expect(librarySession.query.filter.personCategoryIds).toBeUndefined());
    } finally {
      librarySession.setQuery(before);
    }
  });

  it('says the categories could not be read, not that a change was lost', async () => {
    vi.mocked(getPersonCategories).mockRejectedValue(new Error('offline'));
    render(PersonCategories, { person: person([]) });

    expect(await screen.findByRole('alert')).toHaveTextContent(en.frameleaf_person_categories_load_error);
  });
});

describe('person categories (FL-874)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionCaches();
  });

  it('draws a category with no colour of its own by its place in the list', () => {
    expect(categoryColour(seeded[0], 0)).toBe('#2f9e5b');
    expect(categoryColour(seeded[1], 1)).toBe('#2d6cdf');
    expect(categoryColour(category('x', 'X', 9, '#123456'), 9)).toBe('#123456');
  });

  it('saves deletes, renames, colours and new categories, keeping the colours of the rest', async () => {
    vi.mocked(getPersonCategories).mockResolvedValue(seeded);
    const original = await refreshPersonCategories();

    await saveCategoryEdits(
      original,
      [
        { id: 'friends', name: ' Mates ', colour: 'blue' },
        { id: 'work', name: 'Work', colour: 'amber' },
        { name: 'Hiking club', colour: 'purple' },
      ],
      ['family'],
    );

    expect(deletePersonCategory).toHaveBeenCalledWith({ id: 'family' });
    expect(updatePersonCategory).toHaveBeenCalledWith({
      id: 'friends',
      personCategoryUpdateDto: { name: 'Mates', color: '#2d6cdf' },
    });
    // Work had no colour of its own; Family going would have moved it, so it is kept
    expect(updatePersonCategory).toHaveBeenCalledWith({ id: 'work', personCategoryUpdateDto: { color: '#c98a12' } });
    expect(createPersonCategory).toHaveBeenCalledWith({
      personCategoryCreateDto: { name: 'Hiking club', color: '#7a4fc2' },
    });
    expect(getPersonCategories).toHaveBeenCalledTimes(2);
  });

  it('takes deleted categories out of a query, and leaves a query without them as it is', () => {
    const query = librarySession.query;
    const withCategories = {
      ...query,
      filter: { ...query.filter, personCategoryIds: { any: ['family', 'work'], none: ['friends'] } },
    };

    expect(withoutDeletedCategories(withCategories, ['family', 'friends']).filter.personCategoryIds).toEqual({
      any: ['work'],
    });
    expect(withoutDeletedCategories(withCategories, ['family', 'work', 'friends']).filter).not.toHaveProperty(
      'personCategoryIds',
    );
    expect(withoutDeletedCategories(withCategories, ['school'])).toBe(withCategories);
    expect(withoutDeletedCategories(query, ['family'])).toBe(query);
  });

  it('changes nothing it was not asked to', async () => {
    vi.mocked(getPersonCategories).mockResolvedValue(seeded);
    const original = await refreshPersonCategories();
    await saveCategoryEdits(
      original,
      original.map((entry, index) => ({ id: entry.id, name: entry.name, colour: ['green', 'blue', 'amber'][index] })),
      [],
    );
    expect(updatePersonCategory).not.toHaveBeenCalled();
    expect(createPersonCategory).not.toHaveBeenCalled();
    expect(deletePersonCategory).not.toHaveBeenCalled();
  });

  it('never draws categories read before an access change', async () => {
    let answer!: (list: PersonCategoryResponseDto[]) => void;
    vi.mocked(getPersonCategories).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const reading = refreshPersonCategories();
    eventManager.emit('SessionLocked');
    answer(seeded);
    await reading;

    expect(personCategories.list).toEqual([]);
    expect(personCategories.loaded).toBe(false);
  });

  it('stops writing after an access change, and says which deletes went through', async () => {
    vi.mocked(getPersonCategories).mockResolvedValue(seeded);
    const original = await refreshPersonCategories();
    vi.mocked(deletePersonCategory).mockImplementation(() => {
      eventManager.emit('SessionLocked');
      return Promise.resolve() as never;
    });
    const deleted: string[] = [];

    await expect(
      saveCategoryEdits(original, [{ name: 'Hiking club', colour: 'purple' }], ['family', 'friends'], (id) => {
        deleted.push(id);
      }),
    ).rejects.toThrow();

    expect(deleted).toEqual(['family']);
    expect(deletePersonCategory).toHaveBeenCalledTimes(1);
    expect(createPersonCategory).not.toHaveBeenCalled();
  });
});
