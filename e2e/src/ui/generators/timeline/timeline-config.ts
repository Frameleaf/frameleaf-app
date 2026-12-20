import type { AssetVisibility } from '@frameleaf/sdk';
import type { DayPattern, MonthDistribution } from 'src/ui/generators/timeline/distribution-patterns.js';

export const GENERATION_CONSTANTS = {
  VIDEO_PROBABILITY: 0.15,
  GPS_PERCENTAGE: 0.7,
  FAVORITE_PROBABILITY: 0.1,
  MIN_VIDEO_DURATION_SECONDS: 5,
  MAX_VIDEO_DURATION_SECONDS: 300,
  DEFAULT_SEED: 12_345,
  DEFAULT_OWNER_ID: 'user-1',
  MAX_SELECT_ATTEMPTS: 10,
  SPARSE_DAY_COVERAGE: 0.4,
} as const;

export const ASPECT_RATIO_WEIGHTS = {
  '4:3': 0.35,
  '3:2': 0.25,
  '16:9': 0.2,
  '2:3': 0.1,
  '1:1': 0.09,
  '3:1': 0.01,
} as const;

export type MockTimelineAsset = {
  id: string;
  ownerId: string;
  ratio: number;
  thumbhash: string | null;
  localDateTime: string;
  fileCreatedAt: string;
  isFavorite: boolean;
  isTrashed: boolean;
  isVideo: boolean;
  isImage: boolean;
  duration: number | null;
  projectionType: string | null;
  livePhotoVideoId: string | null;
  city: string | null;
  country: string | null;
  people: string[] | null;
  latitude: number | null;
  longitude: number | null;
  visibility: AssetVisibility;
  stack: null;
  checksum: string;
  fileSizeInByte: number;
};

export type MonthSpec = {
  year: number;
  month: number;
  distribution: MonthDistribution;
  pattern: DayPattern;
};

export type TimelineConfig = {
  ownerId?: string;
  months: MonthSpec[];
  seed?: number;
  writeToFile?: boolean;
  outputPath?: string;
};

export type MockAlbum = {
  id: string;
  albumName: string;
  description: string;
  assetIds: string[];
  thumbnailAssetId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MockTimelineData = {
  buckets: Map<string, MockTimelineAsset[]>;
  album: MockAlbum;
};

export type SerializedTimelineData = {
  buckets: Record<string, MockTimelineAsset[]>;
  album: MockAlbum;
};

const ALLOWED_DISTRIBUTIONS: readonly MonthDistribution[] = ['empty', 'sparse', 'medium', 'dense', 'very-dense'];
const ALLOWED_PATTERNS: readonly DayPattern[] = [
  'single-day',
  'consecutive-large',
  'consecutive-small',
  'alternating',
  'sparse-scattered',
  'start-heavy',
  'end-heavy',
  'mid-heavy',
];

const CURATED_RECENT_MONTHS: readonly MonthSpec[] = [
  { year: 2024, month: 12, distribution: 'very-dense', pattern: 'alternating' },
  { year: 2024, month: 11, distribution: 'dense', pattern: 'consecutive-large' },
  { year: 2024, month: 10, distribution: 'medium', pattern: 'mid-heavy' },
  { year: 2024, month: 9, distribution: 'sparse', pattern: 'consecutive-small' },
  { year: 2024, month: 8, distribution: 'empty', pattern: 'single-day' },
  { year: 2024, month: 7, distribution: 'dense', pattern: 'start-heavy' },
  { year: 2024, month: 6, distribution: 'medium', pattern: 'sparse-scattered' },
  { year: 2024, month: 5, distribution: 'sparse', pattern: 'single-day' },
  { year: 2024, month: 4, distribution: 'very-dense', pattern: 'consecutive-large' },
  { year: 2024, month: 3, distribution: 'empty', pattern: 'single-day' },
  { year: 2024, month: 2, distribution: 'medium', pattern: 'end-heavy' },
  { year: 2024, month: 1, distribution: 'dense', pattern: 'alternating' },
  { year: 2023, month: 12, distribution: 'very-dense', pattern: 'end-heavy' },
  { year: 2023, month: 11, distribution: 'sparse', pattern: 'consecutive-small' },
  { year: 2023, month: 10, distribution: 'empty', pattern: 'single-day' },
  { year: 2023, month: 9, distribution: 'medium', pattern: 'alternating' },
  { year: 2023, month: 8, distribution: 'dense', pattern: 'mid-heavy' },
  { year: 2023, month: 7, distribution: 'sparse', pattern: 'sparse-scattered' },
  { year: 2023, month: 6, distribution: 'medium', pattern: 'consecutive-large' },
  { year: 2023, month: 5, distribution: 'empty', pattern: 'single-day' },
  { year: 2023, month: 4, distribution: 'sparse', pattern: 'single-day' },
  { year: 2023, month: 3, distribution: 'dense', pattern: 'start-heavy' },
  { year: 2023, month: 2, distribution: 'medium', pattern: 'alternating' },
  { year: 2023, month: 1, distribution: 'very-dense', pattern: 'consecutive-large' },
];

export function validateTimelineConfig(config: TimelineConfig): void {
  if (!config.months || config.months.length === 0) {
    throw new Error('TimelineConfig must contain at least one month');
  }

  const visited = new Set<string>();
  for (const spec of config.months) {
    if (spec.month < 1 || spec.month > 12) {
      throw new Error(`Invalid month: ${spec.month}. Must be between 1 and 12`);
    }
    if (spec.year < 1900 || spec.year > 2100) {
      throw new Error(`Invalid year: ${spec.year}. Must be between 1900 and 2100`);
    }

    const key = `${spec.year}-${spec.month}`;
    if (visited.has(key)) {
      throw new Error(`Duplicate month found: ${key}`);
    }
    visited.add(key);

    if (spec.distribution && !ALLOWED_DISTRIBUTIONS.includes(spec.distribution)) {
      throw new Error(
        `Invalid distribution: ${spec.distribution}. Must be one of: ${ALLOWED_DISTRIBUTIONS.join(', ')}`,
      );
    }
    if (spec.pattern && !ALLOWED_PATTERNS.includes(spec.pattern)) {
      throw new Error(`Invalid pattern: ${spec.pattern}. Must be one of: ${ALLOWED_PATTERNS.join(', ')}`);
    }
  }

  if (config.seed !== undefined && (config.seed < 0 || !Number.isSafeInteger(config.seed))) {
    throw new Error('Seed must be a non-negative integer');
  }

  if (config.ownerId !== undefined && config.ownerId.trim() === '') {
    throw new Error('Owner ID cannot be an empty string');
  }
}

export function createDefaultTimelineConfig(): TimelineConfig {
  const months: MonthSpec[] = CURATED_RECENT_MONTHS.map((entry) => ({ ...entry }));
  for (let year = 2022; year >= 2000; year--) {
    for (let month = 12; month >= 1; month--) {
      months.push({ year, month, distribution: 'medium', pattern: 'sparse-scattered' });
    }
  }
  return { months, seed: 42 };
}
