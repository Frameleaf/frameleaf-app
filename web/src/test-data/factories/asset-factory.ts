import { faker } from '@faker-js/faker';
import { AssetTypeEnum, AssetVisibility, type AssetResponseDto, type TimeBucketAssetResponseDto } from '@frameleaf/sdk';
import { Sync } from 'factory.ts';
import { DateTime } from 'luxon';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { fromISODateTimeUTCToObject, fromTimelinePlainDateTime } from '$lib/utils/timeline-util';

const MILLISECONDS_PER_HOUR = 3_600_000;
const GOLDEN_STEP = 0.618034;

const pastIsoTimestamp = () => faker.date.past().toISOString();
const pastTimelineDate = () => fromISODateTimeUTCToObject(pastIsoTimestamp());

const buildAssetDefaults = (): Sync.Builder<AssetResponseDto> => ({
  id: faker.string.uuid(),
  ownerId: faker.string.uuid(),
  libraryId: faker.string.uuid(),
  type: faker.helpers.enumValue(AssetTypeEnum),
  visibility: AssetVisibility.Timeline,
  originalPath: faker.system.filePath(),
  originalFileName: faker.system.fileName(),
  originalMimeType: faker.system.mimeType(),
  thumbhash: faker.string.alphanumeric(28),
  checksum: faker.string.alphanumeric(28),
  createdAt: pastIsoTimestamp(),
  updatedAt: pastIsoTimestamp(),
  fileCreatedAt: pastIsoTimestamp(),
  fileModifiedAt: pastIsoTimestamp(),
  localDateTime: pastIsoTimestamp(),
  isFavorite: faker.datatype.boolean(),
  isOffline: faker.datatype.boolean(),
  hasMetadata: faker.datatype.boolean(),
  isArchived: false,
  isTrashed: false,
  isEdited: false,
  duration: null,
  width: faker.number.int({ min: 100, max: 1000 }),
  height: faker.number.int({ min: 100, max: 1000 }),
});

const buildTimelineAssetDefaults = (): Sync.Builder<TimelineAsset> => ({
  id: faker.string.uuid(),
  ownerId: faker.string.uuid(),
  // Deterministic aspect ratios distributed across [0.2, 4.0)
  ratio: Sync.each((sequence) => 0.2 + ((sequence * GOLDEN_STEP) % 3.8)),
  tags: [],
  thumbhash: faker.string.alphanumeric(28),
  localDateTime: pastTimelineDate(),
  createdAt: pastTimelineDate(),
  fileCreatedAt: pastTimelineDate(),
  isFavorite: faker.datatype.boolean(),
  visibility: AssetVisibility.Timeline,
  isTrashed: false,
  isImage: true,
  isVideo: false,
  duration: null,
  stack: null,
  projectionType: null,
  livePhotoVideoId: faker.string.uuid(),
  city: faker.location.city(),
  country: faker.location.country(),
  people: [faker.person.fullName()],
});

const computeUtcOffsetHours = (asset: TimelineAsset): number => {
  // Interpret both wall-clock records in UTC so host timezone and DST rules cannot skew the delta.
  const localMillis = DateTime.fromObject(asset.localDateTime, { zone: 'UTC' }).toMillis();
  const createdMillis = DateTime.fromObject(asset.fileCreatedAt, { zone: 'UTC' }).toMillis();
  return (localMillis - createdMillis) / MILLISECONDS_PER_HOUR;
};

export const assetFactory = Sync.makeFactory<AssetResponseDto>(buildAssetDefaults);

export const timelineAssetFactory = Sync.makeFactory<TimelineAsset>(buildTimelineAssetDefaults);

export const toResponseDto = (...assets: TimelineAsset[]): TimeBucketAssetResponseDto => ({
  id: assets.map((asset) => asset.id),
  ownerId: assets.map((asset) => asset.ownerId),
  city: assets.map((asset) => asset.city),
  country: assets.map((asset) => asset.country),
  duration: assets.map((asset) => asset.duration!),
  visibility: assets.map((asset) => asset.visibility),
  isFavorite: assets.map((asset) => asset.isFavorite),
  isImage: assets.map((asset) => asset.isImage),
  isTrashed: assets.map((asset) => asset.isTrashed),
  livePhotoVideoId: assets.map((asset) => asset.livePhotoVideoId!),
  fileCreatedAt: assets.map((asset) => fromTimelinePlainDateTime(asset.fileCreatedAt).toISO()),
  createdAt: assets.map((asset) => fromTimelinePlainDateTime(asset.createdAt).toISO()),
  localOffsetHours: assets.map((asset) => computeUtcOffsetHours(asset)),
  projectionType: assets.map((asset) => asset.projectionType!),
  ratio: assets.map((asset) => asset.ratio),
  stack: assets.map((asset) => (asset.stack ? [asset.stack.id, String(asset.stack.assetCount)] : null)),
  thumbhash: assets.map((asset) => asset.thumbhash!),
});
