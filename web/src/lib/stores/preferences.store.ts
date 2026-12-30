import { persisted } from 'svelte-persisted-store';
import { browser } from '$app/env';
import { defaultLang } from '$lib/constants';
import {
  defaultAlbumDirectoryView,
  defaultLook2AlbumView,
  type AlbumDirectoryView,
} from '$lib/frameleaf/album-directory';
import type { LibraryLayout } from '$lib/frameleaf/library-session';
import { convertBCP47, getPreferredLocale } from '$lib/utils/i18n';

export interface MapSettings {
  datePreset: 'all' | '30d' | 'year' | 'custom';
  dateAfter: string;
  dateBefore: string;
  includeArchived: boolean;
  withSharedAlbums: boolean;
  withPartners: boolean;
  onlyFavorites: boolean;
  showAssetPanel: boolean;
  loadAllItems: boolean;
  /** Frameleaf 2.0 only (FL-2489): the outlines of parks, and pins for attractions close by. On unless turned off. */
  hideOutlines?: boolean;
  hideNearby?: boolean;
}

export interface AlbumViewSettings {
  view: string;
  filter: string;
  groupBy: string;
  groupOrder: string;
  sortBy: string;
  sortOrder: string;
  showAllAlbums: boolean;
  collapsedGroups: Record<string, string[]>;
}

export interface PlacesViewSettings {
  groupBy: string;
  collapsedGroups: Record<string, string[]>;
}

export enum SortOrder {
  Asc = 'asc',
  Desc = 'desc',
}

export enum AlbumViewMode {
  Cover = 'Cover',
  List = 'List',
}

export enum AlbumFilter {
  All = 'All',
  Owned = 'Owned',
  Shared = 'Shared',
}

export enum AlbumGroupBy {
  None = 'None',
  Year = 'Year',
  Owner = 'Owner',
}

export enum AlbumSortBy {
  Title = 'Title',
  ItemCount = 'ItemCount',
  DateModified = 'DateModified',
  DateCreated = 'DateCreated',
  MostRecentPhoto = 'MostRecentPhoto',
  OldestPhoto = 'OldestPhoto',
}

export enum PlacesGroupBy {
  None = 'None',
  Country = 'Country',
  CountryState = 'CountryState',
}

export const SIDEBAR_DEFAULT_WIDTH = 228;

const DEFAULT_MAP_SETTINGS: MapSettings = {
  datePreset: 'all',
  dateAfter: '',
  dateBefore: '',
  includeArchived: false,
  withSharedAlbums: true,
  withPartners: true,
  onlyFavorites: false,
  showAssetPanel: false,
  loadAllItems: false,
};

const createMergedObjectStore = <T extends object>(storageKey: string, defaults: T) =>
  persisted<T>(
    storageKey,
    { ...defaults },
    {
      serializer: {
        parse: (raw) => ({ ...defaults, ...(JSON.parse(raw ?? 'null') as Partial<T> | null) }),
        stringify: JSON.stringify,
      },
    },
  );

const createBcp47Serializer = (fallback?: string) => ({
  parse: (raw: string) => convertBCP47(raw) || (fallback ?? ''),
  stringify: (value: string) => value ?? '',
});

const detectedLocale = browser ? getPreferredLocale() : undefined;

export const locale = persisted<string>('locale', 'default', {
  serializer: createBcp47Serializer('default'),
});

export const lang = persisted<string>('lang', detectedLocale || defaultLang.code, {
  serializer: createBcp47Serializer(),
});

export const mapSettings = createMergedObjectStore<MapSettings>('map-settings', DEFAULT_MAP_SETTINGS);

export const albumViewSettings = persisted<AlbumViewSettings>('album-view-settings', {
  view: AlbumViewMode.Cover,
  filter: AlbumFilter.All,
  groupBy: AlbumGroupBy.Year,
  groupOrder: SortOrder.Desc,
  sortBy: AlbumSortBy.MostRecentPhoto,
  sortOrder: SortOrder.Desc,
  showAllAlbums: false,
  collapsedGroups: {},
});

export const albumDirectoryView = persisted<AlbumDirectoryView>('frameleaf-album-directory', {
  ...defaultAlbumDirectoryView,
});

/** The 2.0 Albums page's own choices (FL-2485). */
export const look2AlbumsView = persisted<AlbumDirectoryView>('frameleaf-albums-2', { ...defaultLook2AlbumView });

export const placesViewSettings = persisted<PlacesViewSettings>('places-view-settings', {
  groupBy: PlacesGroupBy.CountryState,
  collapsedGroups: {},
});

export const peopleGridSort = persisted<string>('frameleaf-people-sort', 'name');
// Keep cross-tab storage updates active for read-only consumers of peopleGridSort.
// eslint-disable-next-line unicorn/no-top-level-side-effects
peopleGridSort.subscribe(() => {});

export const showDeleteModal = persisted<boolean>('delete-confirm-dialog', true);
export const alwaysLoadOriginalFile = persisted<boolean>('always-load-original-file', false);
export const playVideoThumbnailOnHover = persisted<boolean>('play-video-thumbnail-on-hover', true);
export const loopVideo = persisted<boolean>('loop-video', true);
export const autoPlayVideo = persisted<boolean>('auto-play-video', true);
export const videoQuality = persisted<'auto' | number>('video-quality', 'auto');
export const alwaysLoadOriginalVideo = persisted<boolean>('always-load-original-video', false);
export const libraryStartLayout = persisted<LibraryLayout | null>('frameleaf-library-start', null);
export const albumTreeDropdown = persisted<boolean>('album-tree-open', false);
export const automationsView = persisted<'simple' | 'advanced'>('frameleaf-automations-view', 'simple');
export const sidebarWidth = persisted<number>('sidebar-width', SIDEBAR_DEFAULT_WIDTH);
export const sidebarCollapsed = persisted<boolean>('sidebar-collapsed', false);
export const albumDetailsHidden = persisted<boolean>('album-details-hidden', false);
/** The same for 2.0's Advanced, whose album header is one row until its details are asked for (FL-2499). */
export const albumDetailsInAdvanced = persisted<boolean>('album-details-in-advanced', false);
