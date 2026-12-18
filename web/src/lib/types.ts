import type { LibraryScope, ImageEnrichmentFilter, QueueResponseDto } from '@frameleaf/sdk';
import type { ActionItem } from '@frameleaf/ui';
import type { DateTime } from 'luxon';
import type { SvelteSet } from 'svelte/reactivity';
import { MediaType } from '$lib/constants';

export type LatLng = { lng: number; lat: number };

export type QueueSnapshot = { timestamp: number; snapshot?: QueueResponseDto[] };

export type HeaderButtonActionItem = ActionItem & { data?: { title?: string } };

export enum UploadState {
  PENDING,
  STARTED,
  DONE,
  ERROR,
  DUPLICATED,
  /** FL-835: the account deleted this and asked for deleted items not to be uploaded again. */
  SKIPPED,
}

export type UploadAsset = {
  id: string;
  file: File;
  sidecarFile?: File;
  /** FL-2188: the Photos adjustment data (AAE) kept with it, so a retry sends it again. */
  adjustmentFile?: File;
  assetId?: string;
  isTrashed?: boolean;
  albumId?: string;
  libraryScope?: LibraryScope;
  /** Sent to the Locked folder; a retry must go there again. */
  isLockedAssets?: boolean;
  progress?: number;
  state?: UploadState;
  startDate?: number;
  eta?: number;
  speed?: number;
  error?: unknown;
  message?: string;
  /** FL-835: in flight but stopped for a lost connection; it carries on by itself. */
  paused?: boolean;
  /** FL-835: carrying on from bytes the server already had (after a pause, or a file picked again). */
  resumed?: boolean;
};

export type SearchCameraFilter = {
  make?: string;
  model?: string;
  lensModel?: string;
};

export type SearchDateFilter = {
  takenBefore?: DateTime;
  takenAfter?: DateTime;
};

export type SearchDisplayFilters = {
  isNotInAlbum: boolean;
  isArchive: boolean;
  isFavorite: boolean;
};

export type SearchLocationFilter = {
  country?: string;
  state?: string;
  city?: string;
};

export type SearchFilter = {
  query: string;
  ocr?: string;
  queryType: 'smart' | 'metadata' | 'description' | 'fullPath' | 'ocr';
  personIds: SvelteSet<string>;
  tagIds: SvelteSet<string> | null;
  location: SearchLocationFilter;
  queryAssetId?: string;
  camera: SearchCameraFilter;
  date: SearchDateFilter;
  display: SearchDisplayFilters;
  mediaType: MediaType;
  rating?: number | null;
  imageEnrichment?: ImageEnrichmentFilter | '';
};
