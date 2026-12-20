import { DateTime } from 'luxon';
import { GENERATION_CONSTANTS } from 'src/ui/generators/timeline/timeline-config.js';

const LCG_MULTIPLIER = 1_664_525;
const LCG_INCREMENT = 1_013_904_223;
const LCG_MODULUS = 2_147_483_647;
const ISO_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

export class SeededRandom {
  private state: number;

  constructor(seed: number) {
    this.state = seed;
  }

  next(): number {
    this.state = (this.state * LCG_MULTIPLIER + LCG_INCREMENT) % LCG_MODULUS;
    return this.state / LCG_MODULUS;
  }

  nextInt(min: number, max: number): number {
    return Math.floor(this.next() * (max - min)) + min;
  }

  nextBoolean(probability = 0.5): boolean {
    return this.next() < probability;
  }
}

export function selectRandomDays(daysInMonth: number, numDays: number, rng: SeededRandom): number[] {
  const chosen = new Set<number>();
  const attemptBudget = numDays * GENERATION_CONSTANTS.MAX_SELECT_ATTEMPTS;

  for (let tries = 0; chosen.size < numDays && tries < attemptBudget; tries++) {
    chosen.add(rng.nextInt(1, daysInMonth + 1));
  }

  for (let day = 1; day <= daysInMonth && chosen.size < numDays; day++) {
    chosen.add(day);
  }

  return [...chosen].toSorted((left, right) => right - left);
}

export function selectRandom<T>(arr: T[], rng: SeededRandom): T {
  if (arr.length === 0) {
    throw new Error('Cannot select from empty array');
  }
  return arr[rng.nextInt(0, arr.length)];
}

export function selectRandomMultiple<T>(arr: T[], count: number, rng: SeededRandom): T[] {
  if (arr.length === 0) {
    throw new Error('Cannot select from empty array');
  }
  if (count < 0) {
    throw new Error('Count must be non-negative');
  }
  if (count > arr.length) {
    throw new Error('Count cannot exceed array length');
  }

  const picked: T[] = [];
  const usedIndices = new Set<number>();

  while (picked.length < count) {
    const idx = rng.nextInt(0, arr.length);
    if (!usedIndices.has(idx)) {
      usedIndices.add(idx);
      picked.push(arr[idx]);
    }
  }

  return picked;
}

export function parseTimeBucketKey(timeBucket: string): string {
  if (!timeBucket) {
    throw new Error('timeBucket parameter cannot be empty');
  }

  const parsed = DateTime.fromISO(timeBucket, { zone: 'utc' });
  if (!parsed.isValid) {
    const fallback = timeBucket.match(ISO_DATE_PREFIX);
    return fallback ? fallback[1] : timeBucket;
  }

  return `${parsed.year}-${String(parsed.month).padStart(2, '0')}-01`;
}
