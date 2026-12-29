import { SearchFacetField, type PersonResponseDto, type SearchFilter } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { FILTER_ENTITY_FALLBACK_KEYS, FILTER_ENTITY_FIELDS } from '$lib/frameleaf/search-chips';
import type { FilterPanelOptions } from '$lib/frameleaf/search-options';
import type { PaletteFacets } from '$lib/frameleaf/search-palette';
import { pickLabel, picksOf, type LabelOptions, type SearchWords } from '$lib/frameleaf/search-picks';

/** The words 2.0's search box understands and its labels say, in the person's language. */
export const searchWordsIn = ($t: MessageFormatter, locale?: string | null): SearchWords => ({
  season: (season) => $t('frameleaf_search2_season', { values: { season } }),
  lastSeason: (season) => $t('frameleaf_search2_last_season', { values: { season } }),
  videos: $t('videos'),
  locale: locale ?? undefined,
});

/** Names for ids, from the lists the filter panel loads; a facet names what no list has. */
export const labelOptions = (
  $t: MessageFormatter,
  locale: string | null | undefined,
  options: FilterPanelOptions,
  facets: PaletteFacets,
): LabelOptions => {
  const named = (items: { id: string; name: string }[]) => new Map(items.map(({ id, name }) => [id, name]));
  const listed = (items: { value: string; label: string }[]) =>
    new Map(items.map(({ value, label }) => [value, label]));
  const albums = listed(options.albums);
  const names: Record<string, Map<string, string>> = {
    personIds: named(options.people),
    petIds: named(options.pets),
    personCategoryIds: named(options.personCategories ?? []),
    tagIds: listed(options.tags),
    albumIds: albums,
    albumSubtreeIds: albums,
    landmarkIds: named([
      ...options.landmarks,
      ...(facets[SearchFacetField.Landmarks] ?? []).map(({ value, label }) => ({ id: value, name: label ?? value })),
    ]),
    namedPlaceIds: named(options.namedPlaces),
  };
  return {
    nameFor: (field, id) => {
      // someone without a name, or that no list has, in the words of today's look: never an id
      const kind = field === 'albumSubtreeIds' ? 'album' : FILTER_ENTITY_FIELDS[field];
      return names[field]?.get(id) || (kind && $t(FILTER_ENTITY_FALLBACK_KEYS[kind]));
    },
    locale: locale ?? undefined,
    words: searchWordsIn($t, locale),
  };
};

export type PickItem = {
  value: string;
  label: string;
  /** How many match now. Absent while that is not known, or when it leaves out the words searched for. */
  count?: number;
  /** What it is sorted by, and hidden by at none. */
  rank?: number;
  person?: PersonResponseDto;
};

/** Every value there is, with how many match right now. One that is picked is always among them. */
export const pickItems = (
  $t: MessageFormatter,
  {
    field,
    counted,
    showCounts,
    filter,
    known = [],
    names,
  }: {
    field: string;
    counted?: readonly { value: string; label?: string | null; count: number }[];
    showCounts: boolean;
    filter: SearchFilter;
    known?: PickItem[];
    names: LabelOptions;
  },
): PickItem[] => {
  const counts = counted && new Map(counted.map((item) => [item.value, item] as const));
  const items = new Map(known.map((item) => [item.value, { ...item }]));
  const add = (value: string, label?: string | null) =>
    items.has(value) || items.set(value, { value, label: label || pickLabel($t, field, value, names) });
  for (const { value, label } of counts?.values() ?? []) {
    add(value, label);
  }
  for (const value of Object.values(picksOf(filter, field)).flat()) {
    add(value);
  }
  if (counts) {
    for (const item of items.values()) {
      item.rank = counts.get(item.value)?.count ?? 0;
      item.count = showCounts ? item.rank : undefined;
    }
  }
  return [...items.values()];
};
