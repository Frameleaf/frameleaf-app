import type { AlbumResponseDto } from '@frameleaf/sdk';
import { orderBy } from 'lodash-es';
import { get } from 'svelte/store';
import {
  AlbumGroupBy,
  AlbumSortBy,
  SortOrder,
  albumViewSettings,
  locale,
  type AlbumViewSettings,
} from '$lib/stores/preferences.store';
import { normalizeSearchString } from '$lib/utils/string-utils';

const TOKEN_PATTERN = /[\p{Letter}\p{Number}]+/gu;

const tokenizeForSearch = (input: string): string[] => normalizeSearchString(input).match(TOKEN_PATTERN) ?? [];

/**
 * Builds an order-insensitive tokenized predicate matching album titles and descriptions
 * across punctuation boundaries.
 */
export const createAlbumSearchPredicate = (searchQuery: string): ((album: AlbumResponseDto) => boolean) => {
  const terms = tokenizeForSearch(searchQuery);
  if (terms.length === 0) {
    return () => true;
  }

  return (album: AlbumResponseDto) => {
    const haystack = tokenizeForSearch(`${album.albumName} ${album.description}`).join(' ');
    return terms.every((term) => haystack.includes(term));
  };
};

export interface AlbumSortOptionMetadata {
  id: AlbumSortBy;
  defaultOrder: SortOrder;
  columnStyle: string;
}

export const sortOptionsMetadata: AlbumSortOptionMetadata[] = [
  {
    id: AlbumSortBy.Title,
    defaultOrder: SortOrder.Asc,
    columnStyle: 'text-start w-8/12 sm:w-4/12 md:w-4/12 xl:w-[30%] 2xl:w-[40%]',
  },
  {
    id: AlbumSortBy.ItemCount,
    defaultOrder: SortOrder.Desc,
    columnStyle: 'text-center w-4/12 m:w-2/12 md:w-2/12 xl:w-[15%] 2xl:w-[12%]',
  },
  {
    id: AlbumSortBy.DateModified,
    defaultOrder: SortOrder.Desc,
    columnStyle: 'text-center hidden sm:block w-3/12 xl:w-[15%] 2xl:w-[12%]',
  },
  {
    id: AlbumSortBy.DateCreated,
    defaultOrder: SortOrder.Desc,
    columnStyle: 'text-center hidden sm:block w-3/12 xl:w-[15%] 2xl:w-[12%]',
  },
  {
    id: AlbumSortBy.MostRecentPhoto,
    defaultOrder: SortOrder.Desc,
    columnStyle: 'text-center hidden xl:block xl:w-[15%] 2xl:w-[12%]',
  },
  {
    id: AlbumSortBy.OldestPhoto,
    defaultOrder: SortOrder.Desc,
    columnStyle: 'text-center hidden xl:block xl:w-[15%] 2xl:w-[12%]',
  },
];

export interface AlbumGroup {
  id: string;
  name: string;
  albums: AlbumResponseDto[];
}

export interface AlbumGroupOptionMetadata {
  id: AlbumGroupBy;
  defaultOrder: SortOrder;
  isDisabled: () => boolean;
}

const YEAR_GROUP_INCOMPATIBLE_SORTS = new Set<string>([AlbumSortBy.DateCreated, AlbumSortBy.DateModified]);

export const groupOptionsMetadata: AlbumGroupOptionMetadata[] = [
  {
    id: AlbumGroupBy.None,
    defaultOrder: SortOrder.Asc,
    isDisabled: () => false,
  },
  {
    id: AlbumGroupBy.Year,
    defaultOrder: SortOrder.Desc,
    isDisabled: () => YEAR_GROUP_INCOMPATIBLE_SORTS.has(get(albumViewSettings).sortBy),
  },
  {
    id: AlbumGroupBy.Owner,
    defaultOrder: SortOrder.Asc,
    isDisabled: () => false,
  },
];

export const findGroupOptionMetadata = (groupBy: string): AlbumGroupOptionMetadata =>
  groupOptionsMetadata.find((option) => option.id === groupBy) ?? groupOptionsMetadata[0];

export const getSelectedAlbumGroupOption = (settings: AlbumViewSettings): AlbumGroupBy => {
  const option = findGroupOptionMetadata(settings.groupBy ?? AlbumGroupBy.None);
  return option.isDisabled() ? AlbumGroupBy.None : option.id;
};

const directionSign = (order: SortOrder): 1 | -1 => (order === SortOrder.Desc ? -1 : 1);

export const groupAlbumsByYear = (
  albums: AlbumResponseDto[],
  order: SortOrder,
  useStartDate: boolean,
  unknownYear: string,
): AlbumGroup[] => {
  const buckets = Object.create(null) as Record<string, AlbumGroup>;

  for (const album of albums) {
    const rawDate = useStartDate ? album.startDate : album.endDate;
    const key = rawDate ? String(new Date(rawDate).getFullYear()) : unknownYear;
    const bucket = (buckets[key] ??= { id: key, name: key, albums: [] });
    bucket.albums.push(album);
  }

  const sign = directionSign(order);
  return Object.values(buckets).sort((left, right) => {
    if (left.id === unknownYear) {
      return 1;
    }
    if (right.id === unknownYear) {
      return -1;
    }
    return (Number.parseInt(left.id) - Number.parseInt(right.id)) * sign;
  });
};

export const groupAlbumsByOwner = (
  albums: AlbumResponseDto[],
  order: SortOrder,
  currentUserId: string,
  language: string | undefined,
  ownedLabel: string,
): AlbumGroup[] => {
  // Null-prototype record preserves numeric-key enumeration order while allowing arbitrary keys safely.
  const buckets = Object.create(null) as Record<string, AlbumGroup>;

  for (const album of albums) {
    const owner = album.albumUsers[0].user;
    const bucket = (buckets[owner.id] ??= {
      id: owner.id,
      name: owner.id === currentUserId ? ownedLabel : owner.name,
      albums: [],
    });
    bucket.albums.push(album);
  }

  const sign = directionSign(order);
  let collator: Intl.Collator | undefined;

  return Object.values(buckets).sort((left, right) => {
    if (left.id === currentUserId) {
      return -sign;
    }
    if (right.id === currentUserId) {
      return sign;
    }
    collator ??= new Intl.Collator(language);
    return collator.compare(left.name, right.name) * sign;
  });
};

export const isAlbumGroupCollapsed = (settings: AlbumViewSettings, groupId: string): boolean => {
  if (settings.groupBy === AlbumGroupBy.None) {
    return false;
  }
  return settings.collapsedGroups?.[settings.groupBy]?.includes(groupId) ?? false;
};

export const toggleAlbumGroupCollapsing = (groupId: string): void => {
  const current = get(albumViewSettings);
  if (current.groupBy === AlbumGroupBy.None) {
    return;
  }

  const collapsedMap = (current.collapsedGroups ??= {});
  const collapsedList = (collapsedMap[current.groupBy] ??= []);
  const existingIndex = collapsedList.indexOf(groupId);

  if (existingIndex === -1) {
    collapsedList.push(groupId);
  } else {
    collapsedList.splice(existingIndex, 1);
  }

  albumViewSettings.set(current);
};

const pushUndatedAlbumsLast = (left: AlbumResponseDto, right: AlbumResponseDto): number => {
  if (!left.endDate) {
    return 1;
  }
  if (!right.endDate) {
    return -1;
  }
  return 0;
};

export const stringToSortOrder = (order: string): SortOrder => (order === 'desc' ? SortOrder.Desc : SortOrder.Asc);

type AlbumSorter = (order: SortOrder, albums: AlbumResponseDto[]) => AlbumResponseDto[];

const ALBUM_SORTERS: Record<AlbumSortBy, AlbumSorter> = {
  [AlbumSortBy.Title]: (order, albums) => {
    const sign = directionSign(order);
    let collator: Intl.Collator | undefined;
    return [...albums].sort((left, right) => {
      collator ??= new Intl.Collator(get(locale));
      return collator.compare(left.albumName, right.albumName) * sign;
    });
  },
  [AlbumSortBy.ItemCount]: (order, albums) => orderBy(albums, 'assetCount', [order]),
  [AlbumSortBy.DateModified]: (order, albums) => orderBy(albums, [(album) => new Date(album.updatedAt)], [order]),
  [AlbumSortBy.DateCreated]: (order, albums) => orderBy(albums, [(album) => new Date(album.createdAt)], [order]),
  [AlbumSortBy.MostRecentPhoto]: (order, albums) =>
    orderBy(albums, [(album) => (album.endDate ? new Date(album.endDate) : '')], [order]).sort(pushUndatedAlbumsLast),
  [AlbumSortBy.OldestPhoto]: (order, albums) =>
    orderBy(albums, [(album) => (album.startDate ? new Date(album.startDate) : '')], [order]).sort(
      pushUndatedAlbumsLast,
    ),
};

export const sortAlbums = (
  albums: AlbumResponseDto[],
  { sortBy, orderBy: rawOrder }: { sortBy: string; orderBy: string },
): AlbumResponseDto[] => {
  const sorter = Object.hasOwn(ALBUM_SORTERS, sortBy)
    ? ALBUM_SORTERS[sortBy as AlbumSortBy]
    : ALBUM_SORTERS[AlbumSortBy.DateModified];
  return sorter(stringToSortOrder(rawOrder), albums);
};
