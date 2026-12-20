import {
  AlbumKind,
  AlbumUserRole,
  AssetTypeEnum,
  AssetVisibility,
  UserAvatarColor,
  type AlbumResponseDto,
  type AssetResponseDto,
  type ExifResponseDto,
  type TimeBucketAssetResponseDto,
  type TimeBucketsResponseDto,
  type TimelineHighlightResponseDto,
  type UserResponseDto,
} from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { signupDto } from 'src/fixtures.js';
import { parseTimeBucketKey } from 'src/ui/generators/timeline/utils.js';
import type { MockTimelineAsset, MockTimelineData } from './timeline-config';

export type Changes = {
  albumAdditions: string[];
  assetDeletions: string[];
  assetArchivals: string[];
  assetFavorites: string[];
};

type ChangeLookup = {
  deleted: Set<string>;
  archived: Set<string>;
  favorited: Set<string>;
};

const indexChanges = (changes: Changes): ChangeLookup => ({
  deleted: new Set(changes.assetDeletions),
  archived: new Set(changes.assetArchivals),
  favorited: new Set(changes.assetFavorites),
});

const matchesFilter = (
  asset: MockTimelineAsset,
  isTrashed: boolean | undefined,
  isArchived: boolean | undefined,
  isFavorite: boolean | undefined,
  lookup: ChangeLookup,
): boolean => {
  const effectiveTrashed = asset.isTrashed || lookup.deleted.has(asset.id);
  const effectiveArchived = asset.visibility === 'archive' || lookup.archived.has(asset.id);
  const effectiveFavorite = asset.isFavorite || lookup.favorited.has(asset.id);

  if (isTrashed !== undefined && effectiveTrashed !== isTrashed) {
    return false;
  }
  if (isArchived !== undefined && effectiveArchived !== isArchived) {
    return false;
  }
  return isFavorite === undefined || effectiveFavorite === isFavorite;
};

const applyAssetOverrides = (asset: MockTimelineAsset, lookup: ChangeLookup): MockTimelineAsset => {
  const deleted = lookup.deleted.has(asset.id);
  const archived = lookup.archived.has(asset.id);
  const favorited = lookup.favorited.has(asset.id);
  if (!deleted && !archived && !favorited) {
    return asset;
  }
  return {
    ...asset,
    isFavorite: favorited ? true : asset.isFavorite,
    isTrashed: deleted ? true : asset.isTrashed,
    visibility: archived ? AssetVisibility.Archive : asset.visibility,
  };
};

const buildFallbackOwner = (ownerId: string): UserResponseDto => ({
  id: ownerId,
  email: signupDto.admin.email,
  name: signupDto.admin.name,
  profileImagePath: '',
  profileChangedAt: new Date().toISOString(),
  avatarColor: UserAvatarColor.Blue,
});

export function toColumnarFormat(assets: MockTimelineAsset[]): TimeBucketAssetResponseDto {
  const hasCoordinates = assets.some((item) => item.latitude !== null || item.longitude !== null);
  const columns: TimeBucketAssetResponseDto = {
    id: assets.map((item) => item.id),
    ownerId: assets.map((item) => item.ownerId),
    ratio: assets.map((item) => item.ratio),
    thumbhash: assets.map((item) => item.thumbhash),
    fileCreatedAt: assets.map((item) => item.fileCreatedAt),
    createdAt: assets.map((item) => item.fileCreatedAt),
    localOffsetHours: assets.map(() => 0),
    isFavorite: assets.map((item) => item.isFavorite),
    isTrashed: assets.map((item) => item.isTrashed),
    isImage: assets.map((item) => item.isImage),
    duration: assets.map((item) => item.duration),
    projectionType: assets.map((item) => item.projectionType),
    livePhotoVideoId: assets.map((item) => item.livePhotoVideoId),
    city: assets.map((item) => item.city),
    country: assets.map((item) => item.country),
    visibility: assets.map((item) => item.visibility),
    stack: assets.map(() => null),
  };

  if (hasCoordinates) {
    columns.latitude = assets.map((item) => item.latitude);
    columns.longitude = assets.map((item) => item.longitude);
  }

  return columns;
}

export function getTimeBucket(
  timelineData: MockTimelineData,
  timeBucket: string,
  isTrashed: boolean | undefined,
  isArchived: boolean | undefined,
  isFavorite: boolean | undefined,
  albumId: string | undefined,
  changes: Changes,
): TimeBucketAssetResponseDto {
  const bucketItems = timelineData.buckets.get(parseTimeBucketKey(timeBucket));
  if (!bucketItems) {
    return toColumnarFormat([]);
  }

  const lookup = indexChanges(changes);
  let visible = bucketItems.filter((item) => matchesFilter(item, isTrashed, isArchived, isFavorite, lookup));

  if (albumId) {
    const album = timelineData.album;
    if (!album || album.id !== albumId) {
      return toColumnarFormat([]);
    }
    const memberIds = new Set([...album.assetIds, ...changes.albumAdditions]);
    visible = visible.filter((item) => memberIds.has(item.id));
  }

  return toColumnarFormat(visible.map((item) => applyAssetOverrides(item, lookup)));
}

export function getTimeBuckets(
  timelineData: MockTimelineData,
  isTrashed: boolean | undefined,
  isArchived: boolean | undefined,
  isFavorite: boolean | undefined,
  albumId: string | undefined,
  changes: Changes,
): TimeBucketsResponseDto[] {
  const lookup = indexChanges(changes);
  let albumMemberIds: Set<string> | undefined;

  if (albumId) {
    const album = timelineData.album;
    if (!album || album.id !== albumId) {
      return [];
    }
    albumMemberIds = new Set([...album.assetIds, ...changes.albumAdditions]);
    for (const removedId of changes.assetDeletions) {
      albumMemberIds.delete(removedId);
    }
  }

  const buckets: TimeBucketsResponseDto[] = [];
  for (const [bucketKey, items] of timelineData.buckets) {
    const matchingCount = items.filter((item) => {
      if (albumMemberIds && !albumMemberIds.has(item.id)) {
        return false;
      }
      return matchesFilter(item, isTrashed, isArchived, isFavorite, lookup);
    }).length;

    if (matchingCount > 0) {
      buckets.push({ timeBucket: bucketKey, count: matchingCount });
    }
  }

  return buckets.toSorted(
    (left, right) => DateTime.fromISO(right.timeBucket).toMillis() - DateTime.fromISO(left.timeBucket).toMillis(),
  );
}

export function toAssetResponseDto(asset: MockTimelineAsset, owner?: UserResponseDto): AssetResponseDto {
  const nowIso = new Date().toISOString();
  const baseWidth = asset.ratio > 1 ? 4000 : 3000;
  const computedHeight = Math.round(baseWidth / asset.ratio);
  const extension = asset.isVideo ? 'mp4' : 'jpg';

  const exifInfo: ExifResponseDto = {
    make: null,
    model: null,
    exifImageWidth: baseWidth,
    exifImageHeight: computedHeight,
    fileSizeInByte: asset.fileSizeInByte,
    orientation: '1',
    dateTimeOriginal: asset.fileCreatedAt,
    modifyDate: asset.fileCreatedAt,
    timeZone: asset.latitude === null ? null : 'UTC',
    lensModel: null,
    fNumber: null,
    focalLength: null,
    iso: null,
    exposureTime: null,
    latitude: asset.latitude,
    longitude: asset.longitude,
    city: asset.city,
    country: asset.country,
    state: null,
    description: null,
  };

  return {
    id: asset.id,
    ownerId: asset.ownerId,
    owner: owner ?? buildFallbackOwner(asset.ownerId),
    libraryId: `library-${asset.ownerId}`,
    type: asset.isVideo ? AssetTypeEnum.Video : AssetTypeEnum.Image,
    originalPath: `/original/${asset.id}.${extension}`,
    originalFileName: `${asset.id}.${extension}`,
    originalMimeType: asset.isVideo ? 'video/mp4' : 'image/jpeg',
    thumbhash: asset.thumbhash,
    fileCreatedAt: asset.fileCreatedAt,
    fileModifiedAt: asset.fileCreatedAt,
    localDateTime: asset.localDateTime,
    updatedAt: nowIso,
    createdAt: asset.fileCreatedAt,
    isFavorite: asset.isFavorite,
    isArchived: false,
    isTrashed: asset.isTrashed,
    visibility: asset.visibility,
    duration: asset.duration,
    exifInfo,
    livePhotoVideoId: asset.livePhotoVideoId,
    tags: [],
    people: [],
    stack: asset.stack,
    isOffline: false,
    hasMetadata: true,
    duplicateId: null,
    resized: true,
    checksum: asset.checksum,
    width: exifInfo.exifImageWidth ?? 1,
    height: exifInfo.exifImageHeight ?? 1,
    isEdited: false,
  };
}

export function getAsset(
  timelineData: MockTimelineData,
  assetId: string,
  owner?: UserResponseDto,
): AssetResponseDto | undefined {
  for (const items of timelineData.buckets.values()) {
    const found = items.find((item) => item.id === assetId);
    if (found) {
      return toAssetResponseDto(found, owner);
    }
  }
  return undefined;
}

export function getAlbum(
  timelineData: MockTimelineData,
  ownerId: string,
  albumId: string | undefined,
  changes: Changes,
): AlbumResponseDto | undefined {
  const album = timelineData.album;
  if (!album || (albumId && albumId !== album.id)) {
    return undefined;
  }

  const owner = buildFallbackOwner(ownerId);
  const assetsById = new Map<string, MockTimelineAsset>();
  for (const items of timelineData.buckets.values()) {
    for (const item of items) {
      assetsById.set(item.id, item);
    }
  }

  const resolvedAssets: AssetResponseDto[] = [];
  for (const id of [...album.assetIds, ...(changes.albumAdditions ?? [])]) {
    const found = assetsById.get(id);
    if (found) {
      resolvedAssets.push(toAssetResponseDto(found, owner));
    }
  }

  resolvedAssets.sort(
    (left, right) => DateTime.fromISO(right.localDateTime).toMillis() - DateTime.fromISO(left.localDateTime).toMillis(),
  );

  const newest = resolvedAssets[0];
  const oldest = resolvedAssets.at(-1);

  return {
    kind: AlbumKind.Album,
    id: album.id,
    albumName: album.albumName,
    description: album.description,
    albumThumbnailAssetId: album.thumbnailAssetId,
    createdAt: album.createdAt,
    updatedAt: album.updatedAt,
    albumUsers: [{ user: owner, role: AlbumUserRole.Owner }],
    shared: false,
    hasSharedLink: false,
    isActivityEnabled: true,
    assetCount: resolvedAssets.length,
    parentId: null,
    color: null,
    icon: null,
    sortOrder: null,
    startDate: oldest?.fileCreatedAt,
    endDate: newest?.fileCreatedAt,
    lastModifiedAssetTimestamp: newest?.fileCreatedAt,
  };
}

export function getTimelineHighlights(
  timelineData: MockTimelineData,
  grouping: 'year' | 'month',
  highlightCount: number,
  isTrashed: boolean | undefined,
  isArchived: boolean | undefined,
  isFavorite: boolean | undefined,
  albumId: string | undefined,
  changes: Changes,
): TimelineHighlightResponseDto[] {
  const grouped = new Map<string, { assetIds: string[]; cities: string[] }>();
  const bucketSummaries = getTimeBuckets(timelineData, isTrashed, isArchived, isFavorite, albumId, changes);

  for (const { timeBucket } of bucketSummaries) {
    const columnar = getTimeBucket(timelineData, timeBucket, isTrashed, isArchived, isFavorite, albumId, changes);
    const periodKey = grouping === 'year' ? `${timeBucket.slice(0, 4)}-01-01` : `${timeBucket.slice(0, 7)}-01`;
    const accumulator = grouped.get(periodKey) ?? { assetIds: [], cities: [] };
    accumulator.assetIds.push(...columnar.id);
    for (const city of columnar.city ?? []) {
      if (city) {
        accumulator.cities.push(city);
      }
    }
    grouped.set(periodKey, accumulator);
  }

  return Array.from(grouped, ([timeBucket, { assetIds, cities }]) => {
    const cityFrequency = new Map<string, number>();
    for (const city of cities) {
      cityFrequency.set(city, (cityFrequency.get(city) ?? 0) + 1);
    }

    const topPlaces = [...cityFrequency.entries()]
      .toSorted(([cityA, countA], [cityB, countB]) => countB - countA || cityA.localeCompare(cityB))
      .slice(0, 3)
      .map(([city]) => city);

    return {
      timeBucket,
      count: assetIds.length,
      keyAssetId: assetIds[0] ?? null,
      highlightAssetIds: grouping === 'month' ? assetIds.slice(1, 1 + highlightCount) : [],
      places: topPlaces,
    };
  });
}
