import { generateConsecutiveDays, generateDayAssets } from 'src/ui/generators/timeline/model-objects.js';
import { SeededRandom, selectRandomDays } from 'src/ui/generators/timeline/utils.js';
import { GENERATION_CONSTANTS, type MockTimelineAsset } from './timeline-config';

export type MonthDistribution = 'empty' | 'sparse' | 'medium' | 'dense' | 'very-dense';

export type DayPattern =
  | 'single-day'
  | 'consecutive-large'
  | 'consecutive-small'
  | 'alternating'
  | 'sparse-scattered'
  | 'start-heavy'
  | 'end-heavy'
  | 'mid-heavy';

type CountSampler = (rng: SeededRandom) => number;

type MonthPlacementFn = (
  year: number,
  month: number,
  daysInMonth: number,
  totalAssets: number,
  ownerId: string,
  rng: SeededRandom,
) => MockTimelineAsset[];

const deriveChildRng = (parent: SeededRandom): SeededRandom => new SeededRandom(parent.nextInt(0, 1_000_000));

export const ASSET_DISTRIBUTION: Record<MonthDistribution, CountSampler | null> = {
  empty: null,
  sparse: (rng) => rng.nextInt(3, 9),
  medium: (rng) => rng.nextInt(15, 31),
  dense: (rng) => rng.nextInt(50, 81),
  'very-dense': (rng) => rng.nextInt(80, 151),
};

const placeSingleDay: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) =>
  generateDayAssets(year, month, Math.floor(daysInMonth / 2), totalAssets, ownerId, rng);

const placeConsecutiveLarge: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const span = Math.min(5, Math.floor(totalAssets / 15));
  const firstDay = rng.nextInt(1, daysInMonth - span + 2);
  return generateConsecutiveDays(year, month, firstDay, span, totalAssets, ownerId, rng);
};

const placeConsecutiveSmall: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const collected: MockTimelineAsset[] = [];
  const span = Math.min(totalAssets, Math.floor(daysInMonth / 2));
  const firstDay = rng.nextInt(1, daysInMonth - span + 2);
  let placed = 0;

  for (let offset = 0; offset < span && placed < totalAssets; offset++) {
    const quota = Math.min(3, rng.nextInt(1, 4), totalAssets - placed);
    collected.push(...generateDayAssets(year, month, firstDay + offset, quota, ownerId, deriveChildRng(rng)));
    placed += quota;
  }
  return collected;
};

const placeAlternating: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const collected: MockTimelineAsset[] = [];
  let currentDay = 1;
  let heavyDay = true;
  let placed = 0;

  while (placed < totalAssets && currentDay <= daysInMonth) {
    const desired = heavyDay ? Math.min(25, rng.nextInt(15, 26)) : rng.nextInt(1, 4);
    const quota = Math.min(desired, totalAssets - placed);
    collected.push(...generateDayAssets(year, month, currentDay, quota, ownerId, deriveChildRng(rng)));
    placed += quota;
    currentDay += 1;
    heavyDay = !heavyDay;
  }
  return collected;
};

const placeSparseScattered: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const collected: MockTimelineAsset[] = [];
  const targetDayCount = Math.min(totalAssets, Math.floor(daysInMonth * GENERATION_CONSTANTS.SPARSE_DAY_COVERAGE));
  const chosenDays = selectRandomDays(daysInMonth, targetDayCount, rng);
  let placed = 0;

  for (let idx = 0; idx < chosenDays.length && placed < totalAssets; idx++) {
    const baseShare = Math.floor(totalAssets / targetDayCount);
    const extra = idx === chosenDays.length - 1 ? totalAssets % targetDayCount : 0;
    const quota = baseShare + extra;
    collected.push(...generateDayAssets(year, month, chosenDays[idx], quota, ownerId, deriveChildRng(rng)));
    placed += quota;
  }
  return collected;
};

const placeStartHeavy: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const bulkCount = Math.floor(totalAssets * 0.7);
  const tailCount = totalAssets - bulkCount;
  const collected = generateConsecutiveDays(year, month, 1, 7, bulkCount, ownerId, rng);

  if (tailCount > 0) {
    const midDay = Math.floor(daysInMonth / 2);
    collected.push(...generateDayAssets(year, month, midDay, tailCount, ownerId, deriveChildRng(rng)));
  }
  return collected;
};

const placeEndHeavy: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const bulkCount = Math.floor(totalAssets * 0.7);
  const leadCount = totalAssets - bulkCount;
  const collected: MockTimelineAsset[] = [];

  if (leadCount > 0) {
    collected.push(...generateDayAssets(year, month, 2, leadCount, ownerId, deriveChildRng(rng)));
  }
  collected.push(...generateConsecutiveDays(year, month, daysInMonth - 6, 7, bulkCount, ownerId, rng));
  return collected;
};

const placeMidHeavy: MonthPlacementFn = (year, month, daysInMonth, totalAssets, ownerId, rng) => {
  const coreCount = Math.floor(totalAssets * 0.7);
  const earlyCount = Math.floor((totalAssets - coreCount) / 2);
  const lateCount = totalAssets - coreCount - earlyCount;
  const collected: MockTimelineAsset[] = [];

  if (earlyCount > 0) {
    collected.push(...generateDayAssets(year, month, 2, earlyCount, ownerId, deriveChildRng(rng)));
  }

  const coreStartDay = Math.floor(daysInMonth / 2) - 3;
  collected.push(...generateConsecutiveDays(year, month, coreStartDay, 7, coreCount, ownerId, rng));

  if (lateCount > 0) {
    collected.push(...generateDayAssets(year, month, daysInMonth - 1, lateCount, ownerId, deriveChildRng(rng)));
  }
  return collected;
};

export const DAY_DISTRIBUTION: Record<DayPattern, MonthPlacementFn> = {
  'single-day': placeSingleDay,
  'consecutive-large': placeConsecutiveLarge,
  'consecutive-small': placeConsecutiveSmall,
  alternating: placeAlternating,
  'sparse-scattered': placeSparseScattered,
  'start-heavy': placeStartHeavy,
  'end-heavy': placeEndHeavy,
  'mid-heavy': placeMidHeavy,
};
