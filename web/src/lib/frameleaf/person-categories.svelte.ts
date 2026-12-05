import {
  createPersonCategory,
  deletePersonCategory,
  getPersonCategories,
  updatePersonCategory,
  type PersonCategoryResponseDto,
} from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { sessionCache } from '$lib/frameleaf/session-cache';

/**
 * FL-874: the signed-in person's own categories for people (Family, Friends, Work, and any they make),
 * as the approved prototype draws them (`quick-wins-jan-mar.mjs`, `QuickWinsJanMar.jsx`). The server
 * seeds the first three on the first read and only ever shows an account its own; nothing here is
 * shared with partners.
 */

/** The longest name, as the server allows. */
export const PERSON_CATEGORY_NAME_MAX = 100;

/** The prototype's six colours. A category saved with no colour takes one by its place in the list. */
export const PERSON_CATEGORY_COLOURS: readonly { id: string; hex: string; labelKey: Translations }[] = [
  { id: 'green', hex: '#2f9e5b', labelKey: 'frameleaf_person_category_colour_green' },
  { id: 'blue', hex: '#2d6cdf', labelKey: 'frameleaf_person_category_colour_blue' },
  { id: 'amber', hex: '#c98a12', labelKey: 'frameleaf_person_category_colour_amber' },
  { id: 'pink', hex: '#c2417a', labelKey: 'frameleaf_person_category_colour_pink' },
  { id: 'purple', hex: '#7a4fc2', labelKey: 'frameleaf_person_category_colour_purple' },
  { id: 'grey', hex: '#6b7280', labelKey: 'frameleaf_person_category_colour_grey' },
];

/** The colour a category is drawn in: its own, else the palette's colour for its place in the list. */
export const categoryColour = (category: Pick<PersonCategoryResponseDto, 'color'>, index: number) =>
  category.color || PERSON_CATEGORY_COLOURS[index % PERSON_CATEGORY_COLOURS.length].hex;

/** The palette entry a colour is, for the colour menu; an unknown colour reads as the nearest by index. */
export const categoryColourId = (category: Pick<PersonCategoryResponseDto, 'color'>, index: number) => {
  const hex = categoryColour(category, index).toLowerCase();
  return (
    PERSON_CATEGORY_COLOURS.find((colour) => colour.hex === hex)?.id ??
    PERSON_CATEGORY_COLOURS[index % PERSON_CATEGORY_COLOURS.length].id
  );
};

export const colourHex = (id: string) => PERSON_CATEGORY_COLOURS.find((colour) => colour.id === id)?.hex ?? null;

const byOrder = (categories: PersonCategoryResponseDto[]) =>
  [...categories].sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));

const cache = sessionCache(async () => byOrder(await getPersonCategories()));

/** The categories, kept for the session (dropped on an account or lock change, and after five minutes). */
export const loadPersonCategories = () => cache.get();

class PersonCategoriesState {
  list = $state<PersonCategoryResponseDto[]>([]);
  loaded = $state(false);
}

/** What the People page, the person page and the filter panel draw; `refreshPersonCategories` fills it. */
export const personCategories = new PersonCategoriesState();

let watchesAccess = false;

export const refreshPersonCategories = async ({ force = false }: { force?: boolean } = {}) => {
  if (!watchesAccess) {
    watchesAccess = true;
    // Another account (or a lock change) never sees the categories read before it.
    onLibraryAccessChange(() => {
      personCategories.list = [];
      personCategories.loaded = false;
    });
  }
  if (force) {
    cache.invalidate();
  }
  const list = await loadPersonCategories();
  personCategories.list = list;
  personCategories.loaded = true;
  return list;
};

/** One row of the Edit categories dialog. A row with no `id` is new. */
export type CategoryDraft = { id?: string; name: string; colour: string };

/**
 * Saves what the Edit categories dialog changed: deletes first (people stay; only the category goes),
 * then renames and new colours, then new categories, which the server puts after the others.
 */
export const saveCategoryEdits = async (
  original: PersonCategoryResponseDto[],
  draft: CategoryDraft[],
  removed: string[],
) => {
  for (const id of removed) {
    await deletePersonCategory({ id });
  }
  for (const row of draft) {
    const index = original.findIndex((category) => category.id === row.id);
    if (!row.id || index === -1) {
      continue;
    }
    const before = original[index];
    const name = row.name.trim();
    // A category with no colour of its own is drawn by its place in the list; once one before it goes,
    // it keeps the colour it had by having it saved.
    const colourChanged = row.colour !== categoryColourId(before, index) || (!before.color && removed.length > 0);
    if (name !== before.name || colourChanged) {
      await updatePersonCategory({
        id: row.id,
        personCategoryUpdateDto: {
          ...(name !== before.name && { name }),
          ...(colourChanged && { color: colourHex(row.colour) }),
        },
      });
    }
  }
  for (const row of draft) {
    if (row.id) {
      continue;
    }
    await createPersonCategory({
      personCategoryCreateDto: { name: row.name.trim(), color: colourHex(row.colour) },
    });
  }
  return refreshPersonCategories({ force: true });
};
