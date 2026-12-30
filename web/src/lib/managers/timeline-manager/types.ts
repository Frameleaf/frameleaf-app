import type {
  AssetLockReason,
  AssetStackResponseDto,
  AssetVisibility,
  getTimeBuckets,
  TimelineOrderedSort,
} from '@frameleaf/sdk';
import type { DateAccuracy } from '$lib/frameleaf/approximate-date';
import type { TimelineDate, TimelineDateTime, TimelineYearMonth } from '$lib/utils/timeline-util';
import type { TimelineDay } from './timeline-day.svelte';
import type { ViewerAsset } from './viewer-asset.svelte';

export type AssetApiGetTimeBucketsRequest = Parameters<typeof getTimeBuckets>[0];

/** Calendar or paginated bucket identifier; page stays distinct from calendar display dates. */
export type TimelinePageKey = TimelineYearMonth & {
  page?: number;
};

export type ViewportTopMonth = TimelineYearMonth | 'lead-in' | 'lead-out' | undefined;

export type Direction = 'earlier' | 'later';

/**
 * Grouping mode for the library timeline. Month groups lay out one justified flow per month;
 * year and all groups can stream across loaded month boundaries via flow-support.
 */
export type TimelineGrouping = 'days' | 'months' | 'years' | 'all';

export type TimelineManagerOptions = Omit<
  AssetApiGetTimeBucketsRequest,
  'size' | 'pageSize' | 'locateAssetId' | 'sort'
> & {
  timelineAlbumId?: string;
  /**
   * Flat non-chronological ordering (file name or rating). When set, the manager pages
   * `GET /timeline/ordered` into synthetic month segments in server order.
   */
  orderedBy?: TimelineOrderedSort;
  deferInit?: boolean;
  assetFilter?: Set<string>;
};

export type AssetDescriptor = {
  id: string;
};

export type Viewport = {
  width: number;
  height: number;
};

export type UpdateGeometryOptions = {
  invalidateHeight: boolean;
  noDefer?: boolean;
};

export type TimelineAsset = {
  id: string;
  ownerId: string;
  ratio: number;
  thumbhash: string | null;
  localDateTime: TimelineDateTime;
  createdAt: TimelineDateTime;
  fileCreatedAt: TimelineDateTime;
  visibility: AssetVisibility;
  isFavorite: boolean;
  isTrashed: boolean;
  isVideo: boolean;
  isImage: boolean;
  stack?: AssetStackResponseDto | null;
  duration: number | null;
  projectionType: string | null;
  livePhotoVideoId: string | null;
  city: string | null;
  country: string | null;
  people: string[] | null;
  tags?: string[];
  latitude?: number | null;
  longitude?: number | null;
  /** Approximate capture period when exact capture date is unknown; absent/null for exact dates. */
  dateAccuracy?: DateAccuracy | null;
  /** C2PA Content Credentials AI marker; absent when none or withheld. */
  aiContent?: string | null;
  /** Lock reason for Locked view buckets. */
  lockReason?: AssetLockReason | null;
  /** The owner's Locked rules hide it from everyone else: it is never shared, sent or cast (`mayLeave`). */
  hiddenByRules?: boolean;
  /** True when the backing file is offline in an external library; absent when unknown. */
  isOffline?: boolean;
  /** Number of versions grouped behind this asset in a folder-backed album (including itself). */
  versionCount?: number;
  /** Star rating (-1 rejected, 0 unrated, 1-5); absent when metadata is withheld. */
  rating?: number | null;
  /** Original filename shown in Work view when metadata is available. */
  originalFileName?: string | null;
  /** Pixel dimensions and file size for list view; absent when metadata is withheld. */
  width?: number | null;
  height?: number | null;
  fileSizeInByte?: number | null;
};

export type MoveAsset = {
  asset: TimelineAsset;
  date: TimelineDate;
};

export type AddAsset = {
  type: 'add';
  values: TimelineAsset[];
};

export type UpdateAsset = {
  type: 'update';
  values: TimelineAsset[];
};

export type DeleteAsset = {
  type: 'delete';
  values: string[];
};

export type TrashAssets = {
  type: 'trash';
  values: string[];
};

export type PendingChange = AddAsset | UpdateAsset | DeleteAsset | TrashAssets;

export type ScrubberMonth = {
  year: number;
  month: number;
  title: string;
  height: number;
  assetCount: number;
  /** Marks the trailing "Dates to check" bucket on the scrubber track. */
  toCheck?: boolean;
};

/** Summary of assets with questionable dates reported by the server for the current view. */
export type DatesToCheck = {
  count: number;
  /** Claimed years sorted oldest first. */
  years: number[];
  /** How many of them are dated in the future; the rest have a date a camera clock resets to. */
  future: number;
};

/** Single tile entry inside a cross-month flow along with its owning day group. */
export type FlowItem = {
  viewerAsset: ViewerAsset;
  day: TimelineDay;
};
