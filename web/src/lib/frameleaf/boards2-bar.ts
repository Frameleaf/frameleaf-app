import type { ColorFilter, LibraryItemSearchKind, SearchFilter, TagResponseDto } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import type { DiscoveryQuery } from '$lib/components/discovery/query';
import type { LibraryItemSort } from '$lib/frameleaf/library-item-search';

/** What Boards' toolbar holds and does (`LibraryItemsView`), lent to the 2.0 look, which draws it another way. */
export type BoardsBar = {
  query: DiscoveryQuery;
  setQuery: (query: DiscoveryQuery) => void;
  /** What the page itself states (Boards, the open collection): never a filter to take off. */
  scopeFields: string[];
  kinds: LibraryItemSearchKind[] | undefined;
  types: readonly { id: string; labelKey: Translations; icon: string }[];
  type: string;
  setType: (id: string) => void;
  rating: number;
  setRating: (minimum: number) => void;
  tags: TagResponseDto[];
  tag: TagResponseDto | null;
  setTag: (tag: TagResponseDto | null) => void;
  setColor: (color: ColorFilter | undefined) => void;
  setFilter: (field: keyof SearchFilter & string, condition: object | undefined) => void;
  narrowed: boolean;
  clear: () => void;
  save: () => void;
  sort: LibraryItemSort;
  setSort: (sort: string) => void;
  thumbnailSize: number;
  showFileNames: boolean;
  /** Undefined while there is nothing to select. */
  select: (() => void) | undefined;
  countCapped: boolean;
  textFallback: boolean;
};
