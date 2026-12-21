import type { ImageEnrichmentFilter, LibraryScope, QueueResponseDto } from '@frameleaf/sdk';
import type { ActionItem } from '@frameleaf/ui';
import type { DateTime } from 'luxon';
import type { SvelteSet } from 'svelte/reactivity';
import type { MediaType } from '$lib/constants';

export type LatLng = {
  lng: number;
  lat: number;
};

export type QueueSnapshot = {
  timestamp: number;
  snapshot?: QueueResponseDto[];
};

export type HeaderButtonActionItem = ActionItem & {
  data?: { title?: string };
};

export enum UploadState {
  PENDING,
  STARTED,
  DONE,
  ERROR,
  DUPLICATED,
  /** FL-835: skipped because the user previously deleted this item and disabled re-uploading deleted files. */
  SKIPPED,
}

export type UploadAsset = {
  id: string;
  file: File;
  sidecarFile?: File;
  /** FL-2188: paired Photos adjustment data (AAE) preserved across retries. */
  adjustmentFile?: File;
  assetId?: string;
  isTrashed?: boolean;
  albumId?: string;
  libraryScope?: LibraryScope;
  /** Targets the Locked folder and must be preserved across retries. */
  isLockedAssets?: boolean;
  progress?: number;
  state?: UploadState;
  startDate?: number;
  eta?: number;
  speed?: number;
  error?: unknown;
  message?: string;
  /** FL-835: temporarily paused due to a network drop and will auto-resume. */
  paused?: boolean;
  /** FL-835: continuing an upload from bytes already received by the server. */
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
