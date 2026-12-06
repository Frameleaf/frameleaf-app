import {
  createPersonCategory,
  deletePersonCategory,
  getPersonCategories,
  updatePersonCategory,
  type PersonCategoryResponseDto,
} from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import type { DiscoveryQuery } from '$lib/components/discovery/query';
import { forgetEntityNames } from '$lib/frameleaf/filter-entity-names';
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
/** Moves on with every access change, so work begun for one account never lands in another. */
let accessEpoch = 0;
/** Moves on with every refresh and access change, so only the newest refresh's answer is drawn. */
let refreshEpoch = 0;

const watchAccess = () => {
  if (watchesAccess) {
    return;
  }
  watchesAccess = true;
  // Another account (or a lock change) never sees the categories read before it.
  onLibraryAccessChange(() => {
    accessEpoch++;
    refreshEpoch++;
    personCategories.list = [];
    personCategories.loaded = false;
  });
};

export const refreshPersonCategories = async ({ force = false }: { force?: boolean } = {}) => {
  watchAccess();
  if (force) {
    cache.invalidate();
  }
  const ticket = ++refreshEpoch;
  const list = await loadPersonCategories();
  // an answer read before an access change, or overtaken by a newer refresh, is not drawn
  if (ticket === refreshEpoch) {
    personCategories.list = list;
    personCategories.loaded = true;
  }
  return list;
};

/**
 * The query with deleted categories taken out of its "People in category" condition, so a filter
 * picked before the delete never keeps asking for a category that is gone. The same query when it
 * named none of them.
 */
export const withoutDeletedCategories = (query: DiscoveryQuery, removed: string[]): DiscoveryQuery => {
  const condition = query.filter.personCategoryIds as Record<string, unknown> | undefined;
  if (!condition || removed.length === 0) {
    return query;
  }
  let changed = false;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(condition)) {
    if (!Array.isArray(value)) {
      if (value !== undefined) {
        kept[key] = value;
      }
      continue;
    }
    const ids = value.filter((id) => !removed.includes(id));
    changed ||= ids.length !== value.length;
    if (ids.length > 0) {
      kept[key] = ids;
    }
  }
  if (!changed) {
    return query;
  }
  const filter: Record<string, unknown> = { ...query.filter };
  if (Object.keys(kept).length > 0) {
    filter.personCategoryIds = kept;
  } else {
    delete filter.personCategoryIds;
  }
  return { ...query, filter: filter as DiscoveryQuery['filter'] };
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
  onDeleted?: (id: string) => void,
) => {
  watchAccess();
  const epoch = accessEpoch;
  // Each write goes with whatever session the browser has when it is sent: after an access change the
  // rest of this account's draft must not reach another one.
  const sameAccess = () => {
    if (epoch !== accessEpoch) {
      throw new Error('Library access changed while the categories were being saved');
    }
  };
  try {
    return await writeCategoryEdits(original, draft, removed, sameAccess, onDeleted);
  } finally {
    // a renamed or deleted category's search chip reads its name again
    forgetEntityNames(
      'personCategory',
      original.map((category) => category.id),
    );
  }
};

const writeCategoryEdits = async (
  original: PersonCategoryResponseDto[],
  draft: CategoryDraft[],
  removed: string[],
  sameAccess: () => void,
  onDeleted?: (id: string) => void,
) => {
  for (const id of removed) {
    sameAccess();
    await deletePersonCategory({ id });
    onDeleted?.(id);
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
      sameAccess();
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
    sameAccess();
    await createPersonCategory({
      personCategoryCreateDto: { name: row.name.trim(), color: colourHex(row.colour) },
    });
  }
  sameAccess();
  return refreshPersonCategories({ force: true });
};
