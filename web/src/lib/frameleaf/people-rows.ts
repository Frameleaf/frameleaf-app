import type { PeopleListItemDto, PetResponseDto } from '@frameleaf/sdk';
import { isUnnamedPerson, matchesPersonSearch, type PeopleGridSort } from '$lib/frameleaf/people';
import { isUnnamedPet } from '$lib/frameleaf/pets';

/** People and pets in one shape, for the 2.0 People and Pets page (FL-2486). */
export interface PeopleRow {
  /** The person's id, or `pet:` and the pet's, so the two never meet. */
  id: string;
  person?: PeopleListItemDto;
  pet?: PetResponseDto;
  name: string;
  unnamed: boolean;
  items: number;
  seen: string;
  isFavorite: boolean;
  isHidden: boolean;
  categoryIds: string[];
}

export type PeopleShow = 'all' | 'named' | 'unnamed' | 'look' | 'hidden' | 'pets';

export const personRow = (person: PeopleListItemDto): PeopleRow => ({
  id: person.id,
  person,
  name: person.name,
  unnamed: isUnnamedPerson(person),
  items: person.assetCount,
  seen: person.lastSeenAt ?? '',
  isFavorite: !!person.isFavorite,
  isHidden: person.isHidden,
  categoryIds: person.categoryIds ?? [],
});

export const petRow = (pet: PetResponseDto): PeopleRow => ({
  id: `pet:${pet.id}`,
  pet,
  name: pet.name,
  unnamed: isUnnamedPet(pet),
  items: pet.assetCount,
  seen: pet.lastSeenAt ?? '',
  isFavorite: pet.isFavorite,
  isHidden: pet.isHidden,
  categoryIds: [],
});

/** The way a sort runs until its heading is pressed again: names from A, everything else from the most. */
export const naturalOrder = (sort: PeopleGridSort): 'asc' | 'desc' => (sort === 'name' ? 'asc' : 'desc');

export const sortRows = (rows: PeopleRow[], sort: PeopleGridSort, order = naturalOrder(sort)): PeopleRow[] => {
  const way = order === 'asc' ? 1 : -1;
  // Nobody without a name sorts ahead of somebody with one: there is nothing to sort by.
  const unnamedLast = (a: PeopleRow, b: PeopleRow) => Number(a.unnamed) - Number(b.unnamed);
  const byName = (a: PeopleRow, b: PeopleRow) => a.name.localeCompare(b.name);
  return [...rows].sort((a, b) => {
    if (sort === 'name') {
      return unnamedLast(a, b) || way * byName(a, b);
    }
    const first = sort === 'count' ? a.items - b.items : a.seen.localeCompare(b.seen);
    return way * first || unnamedLast(a, b) || byName(a, b);
  });
};

const SHOWS: Record<PeopleShow, (row: PeopleRow, asking: Set<string>) => boolean> = {
  all: () => true,
  named: (row) => !row.unnamed,
  unnamed: (row) => row.unnamed,
  look: (row, asking) => asking.has(row.id),
  hidden: (row) => row.isHidden,
  pets: (row) => !!row.pet,
};

/** `asking` is who a question is about; a category narrows to people, as pets are in none. */
export const pickRows = (
  rows: PeopleRow[],
  {
    show,
    categoryIds,
    search,
    asking,
  }: { show: PeopleShow; categoryIds: string[]; search: string; asking: Set<string> },
): PeopleRow[] =>
  rows.filter(
    (row) =>
      SHOWS[show](row, asking) &&
      matchesPersonSearch(row, search) &&
      (categoryIds.length === 0 || categoryIds.some((id) => row.categoryIds.includes(id))),
  );

const LEADS = 4;
const MOST_LEADS = 8;

/** Everyday's large portraits: favorites first, then whoever has the most photos, so every row of four is full. */
export const leadRows = (rows: PeopleRow[]): Set<string> => {
  const byItems = sortRows(
    rows.filter(({ items }) => items > 0),
    'count',
  );
  const favorites = byItems.filter(({ isFavorite }) => isFavorite).slice(0, MOST_LEADS);
  const room = Math.max(1, Math.ceil(favorites.length / LEADS)) * LEADS;
  const others = byItems.filter(({ isFavorite }) => !isFavorite).slice(0, room - favorites.length);
  return new Set([...favorites, ...others].map(({ id }) => id));
};
