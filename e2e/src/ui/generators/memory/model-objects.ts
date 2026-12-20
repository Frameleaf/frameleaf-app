import { faker } from '@faker-js/faker';
import { MemoryType, type MemoryResponseDto, type OnThisDayDto } from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { toAssetResponseDto } from 'src/ui/generators/timeline/rest-response.js';
import type { MockTimelineAsset } from 'src/ui/generators/timeline/timeline-config.js';
import { SeededRandom, selectRandomMultiple } from 'src/ui/generators/timeline/utils.js';

export type MemoryConfig = {
  id?: string;
  ownerId: string;
  year: number;
  memoryAt: string;
  isSaved?: boolean;
};

export type MemoryYearConfig = {
  year: number;
  assetCount: number;
};

const sortAssetsDescending = (items: MockTimelineAsset[]): MockTimelineAsset[] =>
  items.toSorted(
    (left, right) => DateTime.fromISO(right.fileCreatedAt).toMillis() - DateTime.fromISO(left.fileCreatedAt).toMillis(),
  );

export function generateMemory(config: MemoryConfig, assets: MockTimelineAsset[]): MemoryResponseDto {
  const timestamp = new Date().toISOString();
  const data: OnThisDayDto = { year: config.year };

  return {
    id: config.id ?? faker.string.uuid(),
    ownerId: config.ownerId,
    type: MemoryType.OnThisDay,
    data,
    memoryAt: config.memoryAt,
    createdAt: timestamp,
    updatedAt: timestamp,
    isSaved: config.isSaved ?? false,
    isHidden: false,
    title: null,
    assets: assets.map((entry) => toAssetResponseDto(entry)),
  };
}

export function generateMemoriesFromTimeline(
  timelineAssets: MockTimelineAsset[],
  ownerId: string,
  memoryConfigs: MemoryYearConfig[],
  seed = 42,
): MemoryResponseDto[] {
  const rng = new SeededRandom(seed);
  const claimedIds = new Set<string>();
  const builtMemories: MemoryResponseDto[] = [];

  for (const spec of memoryConfigs) {
    const candidates = timelineAssets.filter(
      (entry) => !claimedIds.has(entry.id) && DateTime.fromISO(entry.fileCreatedAt).year === spec.year,
    );
    if (candidates.length === 0) {
      continue;
    }

    const pickCount = Math.min(spec.assetCount, candidates.length);
    const chosen = sortAssetsDescending(selectRandomMultiple(candidates, pickCount, rng));
    for (const entry of chosen) {
      claimedIds.add(entry.id);
    }

    const memoryAt = DateTime.now().set({ year: spec.year }).toISO()!;
    builtMemories.push(generateMemory({ ownerId, year: spec.year, memoryAt }, chosen));
  }

  return builtMemories.toSorted((left, right) => Date.parse(right.memoryAt) - Date.parse(left.memoryAt));
}
