import { DateTime } from 'luxon';
import { twMerge } from 'tailwind-merge';

const collectClassTokens = (items: unknown[], output: string[]): void => {
  const count = items.length;
  for (let i = 0; i < count; i++) {
    // eslint-disable-next-line unicorn/no-computed-property-existence-check -- Preserve sparse hole skipping and prototype lookup semantics.
    if (!(i in items)) {
      continue;
    }
    const entry = items[i];
    if (Array.isArray(entry)) {
      collectClassTokens(entry, output);
    } else if (typeof entry === 'string' && entry.length > 0) {
      output.push(entry);
    }
  }
};

export const cleanClass = (...classNames: unknown[]): string => {
  const tokens: string[] = [];
  collectClassTokens(classNames, tokens);
  return twMerge(tokens.join(' '));
};

export const isDefined = <T>(value: T): value is NonNullable<T> => value !== null && value !== undefined;

export const getHeatmapRange = (): { $from: string; to: string } => {
  const end = DateTime.utc().startOf('day');
  const approxStart = end.minus({ weeks: 51 }).plus({ days: 1 });
  const sundayStart = approxStart.minus({ days: approxStart.weekday % 7 });
  return { $from: sundayStart.toISODate()!, to: end.toISODate()! };
};
