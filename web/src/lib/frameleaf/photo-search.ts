import type { SearchFilter, SearchFilterBranch } from '@frameleaf/sdk';
import type { FilterPanelOptions } from '$lib/frameleaf/search-options';
import { fold } from '$lib/frameleaf/search-palette';

/**
 * What the photo picker's one search box looks for (FL-2428). Photos that something typed names come
 * first: a person, pet, place, tag, album, file name or description. Photos that look like the words
 * follow, where the server can tell.
 */
export type PhotoSearchStep = { filter: SearchFilter; /** Search by looks for these words. */ query?: string };

export type PhotoSearch = {
  text: string;
  /** What every result has to be, whatever is typed. */
  base: SearchFilter;
  /** Only photos taken in this month of any year, 0 for January. */
  month?: number;
  options?: FilterPanelOptions;
  /** The words that stand for Favorites, as this person's language has them. */
  favorites: string[];
  smart: boolean;
  /** This year, the newest a month is looked for in. */
  year: number;
};

/** The server takes at most this many alternatives. */
const MAX_BRANCHES = 64;
/** A letter or two matches half the names there are; the first ones do. */
const MAX_NAMES = 50;

type Named = { field: keyof SearchFilterBranch; id: string; name: string };

/** Everything this account has a name for, and the condition that finds its photos. */
const vocabulary = (options: FilterPanelOptions | undefined): Named[] => {
  const entry = (field: Named['field']) => (item: { id: string; name: string }) => ({ field, ...item });
  const place = (field: Named['field']) => (name: string) => ({ field, id: name, name });
  return options
    ? [
        ...options.people.map(entry('personIds')),
        ...options.pets.map(entry('petIds')),
        ...options.tags.map(({ value, label }) => ({ field: 'tagIds' as const, id: value, name: label })),
        ...options.albums.map(({ value, label }) => ({ field: 'albumIds' as const, id: value, name: label })),
        ...options.landmarks.map(entry('landmarkIds')),
        ...(options.namedPlaces ?? []).map(entry('namedPlaceIds')),
        ...options.cities.map(place('city')),
        ...options.states.map(place('state')),
        ...options.countries.map(place('country')),
      ].filter(({ name }) => name)
    : [];
};

const isPlaceName = (field: Named['field']) => ['city', 'state', 'country'].includes(field);

/** One condition per kind of name. */
const conditions = (names: Named[]): SearchFilterBranch[] =>
  [...new Set(names.map(({ field }) => field))].map((field) => {
    const ids = names.filter((item) => item.field === field).map(({ id }) => id);
    return { [field]: isPlaceName(field) ? { in: ids.slice(0, MAX_NAMES) } : { any: ids.slice(0, MAX_NAMES) } };
  });

/** The words of a text without those of a name, or nothing when the name is not in it as whole words. */
const without = (text: string, name: string): string | undefined => {
  const words = text.split(' ');
  const wanted = fold(name).trim().split(/\s+/);
  const at = words.findIndex((_, index) => wanted.every((word, offset) => fold(words[index + offset] ?? '') === word));
  return at === -1 ? undefined : [...words.slice(0, at), ...words.slice(at + wanted.length)].join(' ');
};

/** What a name may be typed as: a person by first name too, a nested tag or album by its own name. */
const spellings = ({ field, name }: Named): string[] => {
  const own = name.split('/').at(-1)!.trim();
  return field === 'personIds' ? [...new Set([own, own.split(' ', 1)[0]])] : [own];
};

/** The names inside a longer text ("Jamie at the beach"), and the words left over. */
const namesInside = (
  text: string,
  search: PhotoSearch,
): { filter: SearchFilterBranch; rest: string; count: number } => {
  const found: Named[] = [];
  let rest = text;
  const typed = vocabulary(search.options)
    .flatMap((item) => spellings(item).map((spelling) => ({ item, spelling })))
    .filter(({ spelling }) => spelling.length > 1)
    .sort((a, b) => b.spelling.length - a.spelling.length);
  let last: { spelling: string; field: string } | undefined;
  for (const { item, spelling } of typed) {
    // two people called Jamie are either of them
    if (last && last.spelling === fold(spelling) && last.field === item.field) {
      found.push(item);
      continue;
    }
    const left = found.some(({ field }) => field === item.field) ? undefined : without(rest, spelling);
    if (left !== undefined) {
      rest = left;
      found.push(item);
      last = { spelling: fold(spelling), field: item.field };
    }
  }
  const filter: SearchFilterBranch = Object.assign({}, ...conditions(found));
  let count = Object.keys(filter).length;
  for (const word of search.favorites) {
    const left = without(rest, word);
    if (left !== undefined) {
      rest = left;
      filter.isFavorite = { eq: true };
      count++;
      break;
    }
  }
  return { filter, rest: rest.trim(), count };
};

const textIn = (text: string): SearchFilterBranch[] => [
  { originalFileName: { like: text } },
  { description: { like: text } },
];

/** `base`, and one of `branches`, and the chosen month. */
const narrowed = (search: PhotoSearch, more: SearchFilterBranch = {}, branches: SearchFilterBranch[] = []) => {
  const filter: SearchFilter = { ...search.base, ...more };
  // a person chosen with a button and another one typed are both wanted
  const chosen = search.base.personIds?.all;
  if (chosen && more.personIds) {
    filter.personIds = { ...more.personIds, all: chosen };
  }
  const { month } = search;
  if (month === undefined) {
    return branches.length > 0 ? { ...filter, or: branches } : filter;
  }
  // ponytail: a month is one date range a year, newest first, as many as the server takes alternatives.
  // That is 64 years without words and at least 5 with them; a month condition on the server lifts it.
  const alternatives = branches.length > 0 ? branches : [{}];
  const years = Math.floor(MAX_BRANCHES / alternatives.length);
  return {
    ...filter,
    or: Array.from({ length: years }, (_, index) => search.year - index).flatMap((year) => {
      const localDateTime = {
        gte: new Date(Date.UTC(year, month)).toISOString(),
        lt: new Date(Date.UTC(year, month + 1)).toISOString(),
      };
      return alternatives.map((branch) => ({ ...branch, localDateTime }));
    }),
  };
};

/** The searches that answer the box, in the order their photos are shown. */
export const photoSearchSteps = (search: PhotoSearch): PhotoSearchStep[] => {
  const text = search.text.trim().replaceAll(/\s+/g, ' ');
  if (!text) {
    return [{ filter: narrowed(search) }];
  }
  const words = fold(text);
  const branches = [
    ...(search.favorites.some((word) => fold(word) === words) ? [{ isFavorite: { eq: true } }] : []),
    ...conditions(vocabulary(search.options).filter(({ name }) => fold(name).includes(words))),
    ...textIn(text),
  ];
  const steps: PhotoSearchStep[] = [{ filter: narrowed(search, {}, branches) }];

  const { filter, rest, count } = namesInside(text, search);
  if (count > 0 && rest) {
    steps.push(
      search.smart
        ? { filter: narrowed(search, filter), query: rest }
        : { filter: narrowed(search, filter, textIn(rest)) },
    );
  } else if (count > 1) {
    steps.push({ filter: narrowed(search, filter) });
  }
  if (search.smart) {
    steps.push({ filter: narrowed(search), query: text });
  }
  return steps;
};
