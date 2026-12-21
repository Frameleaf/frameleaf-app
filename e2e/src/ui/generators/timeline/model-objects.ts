import { faker } from '@faker-js/faker';
import { AssetVisibility } from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { writeFileSync } from 'node:fs';
import { SeededRandom } from 'src/ui/generators/timeline/utils.js';
import { ASSET_DISTRIBUTION, DAY_DISTRIBUTION, type DayPattern, type MonthDistribution } from './distribution-patterns';
import {
  ASPECT_RATIO_WEIGHTS,
  GENERATION_CONSTANTS,
  validateTimelineConfig,
  type MockAlbum,
  type MockTimelineAsset,
  type MockTimelineData,
  type SerializedTimelineData,
  type TimelineConfig,
} from './timeline-config';

const parseAspectRatio = (label: string): number => {
  const [w, h] = label.split(':', 2);
  return Number(w) / Number(h);
};

const sortNewestFirst = (items: MockTimelineAsset[]): MockTimelineAsset[] =>
  items.toSorted(
    (left, right) => DateTime.fromISO(right.localDateTime).toMillis() - DateTime.fromISO(left.localDateTime).toMillis(),
  );

export function generateAspectRatio(rng: SeededRandom): string {
  const roll = rng.next();
  let threshold = 0;

  for (const [label, probability] of Object.entries(ASPECT_RATIO_WEIGHTS)) {
    threshold += probability;
    if (roll < threshold) {
      return label;
    }
  }
  return '16:9';
}

export function generateThumbhash(rng: SeededRandom): string {
  const bytes = Array.from({ length: 10 }, () => rng.nextInt(0, 256).toString(16).padStart(2, '0'));
  return bytes.join('');
}

export function generateDuration(rng: SeededRandom): number {
  const wholeSeconds = rng.nextInt(
    GENERATION_CONSTANTS.MIN_VIDEO_DURATION_SECONDS,
    GENERATION_CONSTANTS.MAX_VIDEO_DURATION_SECONDS,
  );
  return wholeSeconds * 1000 + rng.nextInt(0, 1000);
}

export function generateUUID(): string {
  return faker.string.uuid();
}

export function generateAsset(
  year: number,
  month: number,
  day: number,
  ownerId: string,
  rng: SeededRandom,
): MockTimelineAsset {
  const dayStart = DateTime.fromObject({ year, month, day }, { zone: 'UTC' });
  const captured = faker.date.between({ from: dayStart.toJSDate(), to: dayStart.endOf('day').toJSDate() });
  const isoTimestamp = captured.toISOString();

  const isVideo = rng.next() < GENERATION_CONSTANTS.VIDEO_PROBABILITY;
  const id = generateUUID();
  const includeLocation = rng.next() < GENERATION_CONSTANTS.GPS_PERCENTAGE;
  const aspectRatioLabel = generateAspectRatio(rng);

  return {
    id,
    ownerId,
    ratio: parseAspectRatio(aspectRatioLabel),
    thumbhash: generateThumbhash(rng),
    localDateTime: isoTimestamp,
    fileCreatedAt: isoTimestamp,
    isFavorite: rng.next() < GENERATION_CONSTANTS.FAVORITE_PROBABILITY,
    isTrashed: false,
    isVideo,
    isImage: !isVideo,
    duration: isVideo ? generateDuration(rng) : null,
    projectionType: null,
    livePhotoVideoId: null,
    city: includeLocation ? faker.location.city() : null,
    country: includeLocation ? faker.location.country() : null,
    people: null,
    latitude: includeLocation ? faker.location.latitude() : null,
    longitude: includeLocation ? faker.location.longitude() : null,
    visibility: AssetVisibility.Timeline,
    stack: null,
    fileSizeInByte: faker.number.int({ min: 510, max: 5_000_000 }),
    checksum: faker.string.alphanumeric({ length: 5 }),
  };
}

export function generateDayAssets(
  year: number,
  month: number,
  day: number,
  assetCount: number,
  ownerId: string,
  rng: SeededRandom,
): MockTimelineAsset[] {
  return Array.from({ length: assetCount }, () => generateAsset(year, month, day, ownerId, rng));
}

export function generateConsecutiveDays(
  year: number,
  month: number,
  startDay: number,
  numDays: number,
  totalAssets: number,
  ownerId: string,
  rng: SeededRandom,
): MockTimelineAsset[] {
  const items: MockTimelineAsset[] = [];
  const perDayBase = Math.floor(totalAssets / numDays);

  for (let offset = 0; offset < numDays; offset++) {
    const quota = offset === numDays - 1 ? totalAssets - perDayBase * (numDays - 1) : perDayBase;
    const dayRng = new SeededRandom(rng.nextInt(0, 1_000_000) + offset * 100);
    items.push(...generateDayAssets(year, month, startDay + offset, quota, ownerId, dayRng));
  }

  return items;
}

export function generateMonthAssets(
  year: number,
  month: number,
  ownerId: string,
  distribution: MonthDistribution = 'medium',
  pattern: DayPattern = 'consecutive-large',
  rng: SeededRandom,
): MockTimelineAsset[] {
  const daysInMonth = new Date(year, month, 0).getDate();
  if (distribution === 'empty') {
    return [];
  }

  const countSampler = ASSET_DISTRIBUTION[distribution];
  if (!countSampler) {
    console.warn(`Unknown distribution: ${distribution}, defaulting to medium`);
    return [];
  }
  const totalCount = countSampler(rng);

  const placement = DAY_DISTRIBUTION[pattern];
  if (!placement) {
    console.warn(`Unknown pattern: ${pattern}, defaulting to consecutive-large`);
    const span = Math.min(5, Math.floor(totalCount / 15));
    const firstDay = rng.nextInt(1, daysInMonth - span + 2);
    return sortNewestFirst(generateConsecutiveDays(year, month, firstDay, span, totalCount, ownerId, rng));
  }

  return sortNewestFirst(placement(year, month, daysInMonth, totalCount, ownerId, rng));
}

const buildSampleAlbum = (allAssets: MockTimelineAsset[], rng: SeededRandom): MockAlbum => {
  const desiredCount = Math.min(allAssets.length, rng.nextInt(10, 31));
  const picked: MockTimelineAsset[] = [];
  const chosenIndices = new Set<number>();

  while (picked.length < desiredCount && chosenIndices.size < allAssets.length) {
    const candidateIdx = rng.nextInt(0, allAssets.length);
    if (!chosenIndices.has(candidateIdx)) {
      chosenIndices.add(candidateIdx);
      picked.push(allAssets[candidateIdx]);
    }
  }

  const assetIds = sortNewestFirst(picked).map((item) => item.id);
  const timestamp = new Date().toISOString();

  return {
    id: generateUUID(),
    albumName: 'Test Album',
    description: 'A mock album for testing',
    assetIds,
    thumbnailAssetId: assetIds[0] ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
};

export function generateTimelineData(config: TimelineConfig): MockTimelineData {
  validateTimelineConfig(config);

  const buckets = new Map<string, MockTimelineAsset[]>();
  const rootRng = new SeededRandom(config.seed || GENERATION_CONSTANTS.DEFAULT_SEED);
  faker.seed(rootRng.nextInt(0, 1_000_000));

  for (const spec of config.months) {
    const monthRng = new SeededRandom(rootRng.nextInt(0, 1_000_000));
    const owner = config.ownerId || generateUUID();
    const assets = generateMonthAssets(spec.year, spec.month, owner, spec.distribution, spec.pattern, monthRng);

    if (assets.length > 0) {
      const paddedMonth = String(spec.month).padStart(2, '0');
      buckets.set(`${spec.year}-${paddedMonth}-01`, assets);
    }
  }

  const flattenedAssets = buckets.values().toArray().flat();
  const album = buildSampleAlbum(flattenedAssets, rootRng);

  if (config.writeToFile) {
    const destination = config.outputPath || '/tmp/timeline-data.json';
    const serialized: SerializedTimelineData = {
      buckets: Object.fromEntries(buckets),
      album,
    };
    try {
      writeFileSync(destination, JSON.stringify(serialized, null, 2));
      console.log(`Timeline data written to ${destination}`);
    } catch (error) {
      console.error(`Failed to write timeline data to ${destination}:`, error);
    }
  }

  return { buckets, album };
}
