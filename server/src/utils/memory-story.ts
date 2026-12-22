import { DateTime } from 'luxon';
import { LANDMARK_WIDE_RADIUS_M } from 'src/constants.js';

/**
 * Event-story grouping (FL-62).
 *
 * Everything here is pure so the timezone, diversity and duplicate-suppression rules can be
 * tested without a database. The one rule that matters most: an asset's `localDateTime` is
 * the wall-clock time where the photograph was taken, stored as a UTC instant. Grouping,
 * day counting and the story's date range are therefore all computed in the fixed `utc`
 * zone — never in the server's zone and never in the viewer's. A trip that crosses a
 * timezone or the international date line still reads as the days the owner lived through.
 */

/** a gap longer than this between consecutive captures ends an event */
export const EVENT_GAP_HOURS = 20;

/** a shorter gap still ends an event when the place changed, so a same-day flight splits */
export const PLACE_CHANGE_GAP_HOURS = 6;

/** an event has to span at least this many distinct local days to be a story */
export const MIN_EVENT_DAYS = 2;

/** and hold at least this many assets, so a stray pair of photographs is not a trip */
export const MIN_EVENT_ASSETS = 8;

/** the most assets a story keeps; the rest are dropped by the diversity pass */
export const MAX_EVENT_ASSETS = 60;

/** two captures closer together than this are treated as the same moment (burst) */
export const BURST_SECONDS = 20;

/** a visit to a landmark is a story on a single day, with this many assets (FL-356) */
export const MIN_LANDMARK_ASSETS = 5;

/** the share of an event's assets a landmark has to hold for the event to be a visit to it */
export const LANDMARK_SHARE = 0.6;

/** a landmark photographed on more local days than this in a year is part of home, not a visit */
export const MAX_LANDMARK_DAYS_PER_YEAR = 6;

export type StoryLandmark = { id: string; name: string; kind: string; rank: number; radiusM: number };

export type StoryCandidate = {
  id: string;
  /** the asset's local wall clock, stored as a UTC instant */
  localDateTime: Date;
  city: string | null;
  state: string | null;
  country: string | null;
  /** every landmark the asset was taken at, in any order */
  landmarks?: StoryLandmark[];
  /** FL-949: where the asset was taken, when it says */
  latitude?: number | null;
  longitude?: number | null;
};

export type StoryPlace = {
  city: string | null;
  state: string | null;
  country: string | null;
};

export type EventStoryGroup = {
  /** inclusive local-date bounds, `yyyy-MM-dd`, in the owner's local capture time */
  startDate: string;
  endDate: string;
  /** the first and last capture instants, so the memory can be sorted and shown */
  startAt: Date;
  endAt: Date;
  /** number of distinct local days the event covers */
  dayCount: number;
  place: StoryPlace | null;
  /** the landmark the event was a visit to, when most of it was taken at one (FL-356) */
  landmark?: Pick<StoryLandmark, 'id' | 'name' | 'kind'>;
  /** the assets the story keeps, in capture order */
  assetIds: string[];
  /** how many candidates the event held before the diversity pass */
  totalAssets: number;
};

const localDay = (value: Date) => DateTime.fromJSDate(value, { zone: 'utc' }).toFormat('yyyy-MM-dd');

const placeKey = (candidate: StoryCandidate) =>
  [candidate.city, candidate.state, candidate.country].filter(Boolean).join('|');

const hoursBetween = (from: Date, to: Date) => Math.abs(to.getTime() - from.getTime()) / 3_600_000;

/**
 * Removes near-simultaneous captures (bursts and live-photo siblings) so one moment does
 * not dominate a story. The first asset of a burst is the one kept, which keeps the result
 * stable across regenerations.
 */
export const suppressBursts = <T extends { localDateTime: Date }>(candidates: T[]): T[] => {
  const kept: T[] = [];
  let previous: T | undefined;

  for (const candidate of candidates) {
    if (
      previous &&
      Math.abs(candidate.localDateTime.getTime() - previous.localDateTime.getTime()) < BURST_SECONDS * 1000
    ) {
      continue;
    }
    kept.push(candidate);
    previous = candidate;
  }

  return kept;
};

/**
 * Keeps at most `limit` assets, spread evenly across the event's local days by taking one
 * asset per day in rotation. A day with three photographs is therefore not drowned out by a
 * day with three hundred, and the result stays in capture order.
 */
export const diversifyByDay = <T extends { id: string; localDateTime: Date }>(
  candidates: T[],
  limit = MAX_EVENT_ASSETS,
): T[] => diversifyByBucket(candidates, limit, (candidate) => localDay(candidate.localDateTime));

/** The same rotation by local month, for a year-long recap (FL-62). */
export const diversifyByMonth = <T extends { id: string; localDateTime: Date }>(
  candidates: T[],
  limit = MAX_EVENT_ASSETS,
): T[] =>
  diversifyByBucket(candidates, limit, (candidate) =>
    DateTime.fromJSDate(candidate.localDateTime, { zone: 'utc' }).toFormat('yyyy-MM'),
  );

/** The same rotation by local year, for a birthday that spans a person's whole library (FL-62). */
export const diversifyByYear = <T extends { id: string; localDateTime: Date }>(
  candidates: T[],
  limit = MAX_EVENT_ASSETS,
): T[] =>
  diversifyByBucket(candidates, limit, (candidate) =>
    DateTime.fromJSDate(candidate.localDateTime, { zone: 'utc' }).toFormat('yyyy'),
  );

const diversifyByBucket = <T extends { id: string }>(
  candidates: T[],
  limit: number,
  bucketOf: (value: T) => string,
): T[] => {
  if (candidates.length <= limit) {
    return candidates;
  }

  const byDay = new Map<string, T[]>();
  for (const candidate of candidates) {
    const day = bucketOf(candidate);
    const bucket = byDay.get(day);
    if (bucket) {
      bucket.push(candidate);
    } else {
      byDay.set(day, [candidate]);
    }
  }

  const days = byDay.keys().toArray().sort();
  const kept = new Set<string>();
  let round = 0;

  while (kept.size < limit) {
    let added = false;
    for (const day of days) {
      const bucket = byDay.get(day)!;
      if (round >= bucket.length) {
        continue;
      }
      kept.add(bucket[round].id);
      added = true;
      if (kept.size >= limit) {
        break;
      }
    }
    if (!added) {
      break;
    }
    round++;
  }

  return candidates.filter(({ id }) => kept.has(id));
};

/**
 * The calendar day a birthday falls on in `year` (FL-62): the same month and day, except that
 * 29 February is kept on 28 February outside leap years. Returns null for an unreadable date.
 */
export const birthdayOn = (birthDate: string, year: number): string | null => {
  const born = DateTime.fromISO(birthDate.slice(0, 10), { zone: 'utc' });
  if (!born.isValid) {
    return null;
  }
  const leapDay = born.month === 2 && born.day === 29;
  const day = DateTime.utc(year, born.month, leapDay && !DateTime.utc(year).isInLeapYear ? 28 : born.day);
  return day.toFormat('yyyy-MM-dd');
};

/** The age reached on the birthday in `year`, or null when the birth year is not a real one. */
export const birthdayAge = (birthDate: string, year: number): number | null => {
  const born = DateTime.fromISO(birthDate.slice(0, 10), { zone: 'utc' });
  if (!born.isValid || born.year < 1850) {
    return null;
  }
  const age = year - born.year;
  return age >= 0 ? age : null;
};

/**
 * When a memory for one calendar day shows (FL-62): from the moment that day starts anywhere
 * (UTC+14) until it has ended everywhere (UTC-12). Clients then decide "today" from their own
 * local date, so a birthday is today in every time zone on the day itself.
 */
export const calendarDayWindow = (date: string) => ({
  showAt: DateTime.fromISO(date, { zone: 'Etc/GMT-14' }).startOf('day').toUTC().toJSDate(),
  hideAt: DateTime.fromISO(date, { zone: 'Etc/GMT+12' }).endOf('day').toUTC().toJSDate(),
});

/** the place most of the event's assets carry, or null when the event has no location at all */
export const dominantPlace = (candidates: StoryCandidate[]): StoryPlace | null => {
  const counts = new Map<string, { place: StoryPlace; count: number }>();

  for (const candidate of candidates) {
    const key = placeKey(candidate);
    if (!key) {
      continue;
    }
    const entry = counts.get(key);
    if (entry) {
      entry.count++;
    } else {
      counts.set(key, {
        place: { city: candidate.city, state: candidate.state, country: candidate.country },
        count: 1,
      });
    }
  }

  let winner: { place: StoryPlace; count: number } | undefined;
  for (const entry of counts.values()) {
    if (!winner || entry.count > winner.count) {
      winner = entry;
    }
  }

  return winner?.place ?? null;
};

/**
 * The landmark an event was a visit to: one that holds most of its assets. Where several do, the
 * choice is the one a single photo is labelled with (`mostSpecificLandmark` in the search
 * repository): a specific spot before the wide area around it, then the most famous. A day split
 * between two parks of one resort is therefore a day at the resort.
 */
export const dominantLandmark = (candidates: StoryCandidate[]): StoryLandmark | null => {
  const counts = new Map<string, { landmark: StoryLandmark; count: number }>();
  for (const { landmarks } of candidates) {
    for (const landmark of landmarks ?? []) {
      const entry = counts.get(landmark.id);
      if (entry) {
        entry.count++;
      } else {
        counts.set(landmark.id, { landmark, count: 1 });
      }
    }
  }

  const wide = (landmark: StoryLandmark) => Number(landmark.radiusM > LANDMARK_WIDE_RADIUS_M);
  const [best] = counts
    .values()
    .filter(({ count }) => count >= candidates.length * LANDMARK_SHARE)
    .map(({ landmark }) => landmark)
    .toArray()
    .toSorted(
      (a, b) => wide(a) - wide(b) || b.rank - a.rank || a.radiusM - b.radiusM || a.id.localeCompare(b.id, 'en'),
    );
  return best ?? null;
};

/**
 * Splits a single owner's candidates into multi-day events.
 *
 * `candidates` must be that one owner's assets in ascending `localDateTime` order; the
 * caller owns the access check, because nothing here can tell whose assets these are.
 *
 * Landmarks count only when `frequentLandmarkIds` is given (FL-356). A visit to a landmark is then
 * a story even on a single day, unless the landmark is one of those: a place the owner is at all
 * year is not an outing.
 */
const isEventSplit = (previous: StoryCandidate, candidate: StoryCandidate): boolean => {
  const gap = hoursBetween(previous.localDateTime, candidate.localDateTime);
  const movedOn = placeKey(previous) !== '' && placeKey(candidate) !== '' && placeKey(previous) !== placeKey(candidate);
  return gap > EVENT_GAP_HOURS || (movedOn && gap > PLACE_CHANGE_GAP_HOURS);
};

/**
 * Splits off the trailing run of a chronological chunk so bounded/paged scans can carry only the
 * still-open run into the next chunk without cutting trips at slice boundaries.
 */
export const splitTrailingEventRun = <T extends StoryCandidate>(candidates: T[]): { complete: T[]; trailing: T[] } => {
  if (candidates.length === 0) {
    return { complete: [], trailing: [] };
  }
  let start = candidates.length - 1;
  while (start > 0 && !isEventSplit(candidates[start - 1], candidates[start])) {
    start -= 1;
  }
  return {
    complete: candidates.slice(0, start),
    trailing: candidates.slice(start),
  };
};

export const groupEventStories = (
  candidates: StoryCandidate[],
  frequentLandmarkIds?: ReadonlySet<string>,
): EventStoryGroup[] => {
  if (candidates.length === 0) {
    return [];
  }

  const runs: StoryCandidate[][] = [];
  let run: StoryCandidate[] = [];

  for (const candidate of candidates) {
    const previous = run.at(-1);
    if (!previous) {
      run = [candidate];
      continue;
    }

    if (isEventSplit(previous, candidate)) {
      runs.push(run);
      run = [candidate];
    } else {
      run.push(candidate);
    }
  }
  runs.push(run);

  const stories: EventStoryGroup[] = [];

  for (const entries of runs) {
    const deduplicated = suppressBursts(entries);
    const days = new Set(deduplicated.map(({ localDateTime }) => localDay(localDateTime)));

    const landmark = frequentLandmarkIds ? dominantLandmark(deduplicated) : null;
    const isTrip = days.size >= MIN_EVENT_DAYS && deduplicated.length >= MIN_EVENT_ASSETS;
    // ponytail: a visit is found only as its own run; one on a day of other photos in the same town
    // is missed. Look for visits per local day if that turns out to matter.
    const isVisit = !!landmark && deduplicated.length >= MIN_LANDMARK_ASSETS && !frequentLandmarkIds?.has(landmark.id);
    if (!isTrip && !isVisit) {
      continue;
    }

    const kept = diversifyByDay(deduplicated);
    const first = deduplicated[0];
    const last = deduplicated.at(-1)!;

    stories.push({
      startDate: localDay(first.localDateTime),
      endDate: localDay(last.localDateTime),
      startAt: first.localDateTime,
      endAt: last.localDateTime,
      dayCount: days.size,
      place: dominantPlace(deduplicated),
      ...(landmark && { landmark: { id: landmark.id, name: landmark.name, kind: landmark.kind } }),
      assetIds: kept.map(({ id }) => id),
      totalAssets: deduplicated.length,
    });
  }

  return stories;
};

/** the display label for a story's place, or undefined when there is no usable location */
export const placeLabel = (place: StoryPlace | null): string | undefined => {
  if (!place) {
    return undefined;
  }
  const parts = [place.city, place.city ? null : place.state, place.country].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : undefined;
};

/** Distinct city/region names present across a story's candidates, most frequent first (up to 4). */
export const distinctStoryPlaces = (candidates: readonly StoryCandidate[], limit = 4): string[] => {
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    const label = candidate.city?.trim() || candidate.state?.trim() || candidate.country?.trim();
    if (!label) {
      continue;
    }
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts]
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en'))
    .slice(0, limit)
    .map(([name]) => name);
};

/* -------------------------------------------------------------------------------------------- */
/* Holiday & seasonal story detection                                                           */
/* -------------------------------------------------------------------------------------------- */

export const MIN_HOLIDAY_ASSETS = 6;

export type HolidayKind = 'christmas' | 'new_years' | 'thanksgiving' | 'halloween' | 'valentines';

export type HolidayStoryGroup = EventStoryGroup & {
  holidayKind: HolidayKind;
  title: string;
};

/** 4th Thursday of November for US Thanksgiving in `year`. */
const usThanksgivingDay = (year: number): DateTime => {
  const nov1 = DateTime.utc(year, 11, 1);
  // Luxon weekday: 1=Mon .. 4=Thu .. 7=Sun
  const offsetToFirstThu = (4 - nov1.weekday + 7) % 7;
  return nov1.plus({ days: offsetToFirstThu + 21 });
};

type HolidayWindow = {
  kind: HolidayKind;
  year: number;
  title: string;
  days: readonly string[];
};

const holidayWindowsForYear = (year: number): HolidayWindow[] => {
  const thanksgiving = usThanksgivingDay(year);
  return [
    {
      kind: 'valentines',
      year,
      title: `Valentine's Day ${year}`,
      days: [`${year}-02-14`],
    },
    {
      kind: 'halloween',
      year,
      title: `Halloween ${year}`,
      days: [`${year}-10-30`, `${year}-10-31`, `${year}-11-01`],
    },
    {
      kind: 'thanksgiving',
      year,
      title: `Thanksgiving ${year}`,
      days: [0, 1, 2, 3].map((offset) => thanksgiving.plus({ days: offset }).toFormat('yyyy-MM-dd')),
    },
    {
      kind: 'christmas',
      year,
      title: `Christmas ${year}`,
      days: [`${year}-12-23`, `${year}-12-24`, `${year}-12-25`, `${year}-12-26`],
    },
    {
      kind: 'new_years',
      year: year + 1,
      title: `New Year's ${year + 1}`,
      days: [`${year}-12-31`, `${year + 1}-01-01`, `${year + 1}-01-02`],
    },
  ];
};

/**
 * Finds iconic holiday moments (Christmas, New Year's, Thanksgiving, Halloween, Valentine's Day)
 * across an owner's chronologically ordered candidates. Uses the same burst suppression and
 * day-diversification rules as `groupEventStories`.
 */
export const detectHolidayStories = (candidates: StoryCandidate[]): HolidayStoryGroup[] => {
  if (candidates.length < MIN_HOLIDAY_ASSETS) {
    return [];
  }

  const years = new Set<number>();
  const byDay = new Map<string, StoryCandidate[]>();
  for (const candidate of candidates) {
    const day = localDay(candidate.localDateTime);
    years.add(Number(day.slice(0, 4)));
    const bucket = byDay.get(day);
    if (bucket) {
      bucket.push(candidate);
    } else {
      byDay.set(day, [candidate]);
    }
  }

  // Include year - 1 so Jan 1–2 New Year's captures pair with Dec 31 of the prior year.
  const expandedYears = new Set<number>(years);
  for (const year of years) {
    expandedYears.add(year - 1);
  }

  const stories: HolidayStoryGroup[] = [];
  for (const year of [...expandedYears].sort((a, b) => a - b)) {
    for (const window of holidayWindowsForYear(year)) {
      const matching: StoryCandidate[] = [];
      for (const day of window.days) {
        const bucket = byDay.get(day);
        if (bucket) {
          for (const candidate of bucket) {
            matching.push(candidate);
          }
        }
      }
      if (matching.length < MIN_HOLIDAY_ASSETS) {
        continue;
      }

      const deduplicated = suppressBursts(matching);
      if (deduplicated.length < MIN_HOLIDAY_ASSETS) {
        continue;
      }

      const kept = diversifyByDay(deduplicated);
      const first = deduplicated[0];
      const last = deduplicated.at(-1)!;
      const days = new Set(deduplicated.map(({ localDateTime }) => localDay(localDateTime)));

      stories.push({
        holidayKind: window.kind,
        title: window.title,
        startDate: localDay(first.localDateTime),
        endDate: localDay(last.localDateTime),
        startAt: first.localDateTime,
        endAt: last.localDateTime,
        dayCount: days.size,
        place: dominantPlace(deduplicated),
        assetIds: kept.map(({ id }) => id),
        totalAssets: deduplicated.length,
      });
    }
  }

  return stories;
};

export type FinalizedEventStory<T extends StoryCandidate> = {
  story: EventStoryGroup;
  keptCandidates: T[];
};

export type FinalizedHolidayStory<T extends StoryCandidate> = {
  story: HolidayStoryGroup;
  keptCandidates: T[];
};

/**
 * Bounded single-pass accumulator for one chronological story run (either a trip or a holiday
 * window). Computes exact burst suppression, total asset count, distinct day count, dominant
 * place, and `diversifyByDay(..., MAX_EVENT_ASSETS)` output while retaining at most
 * `MAX_EVENT_ASSETS` candidates for each of the first `MAX_EVENT_ASSETS` local days.
 */
class BoundedStoryAccumulator<T extends StoryCandidate> {
  private lastKeptAtMs: number | null = null;
  private first: T | null = null;
  private last: T | null = null;
  private totalAssets = 0;
  private readonly days = new Set<string>();
  private readonly placeCounts = new Map<string, { place: StoryPlace; count: number }>();
  private readonly keptByDay = new Map<string, T[]>();

  add(candidate: T): void {
    const ts = candidate.localDateTime.getTime();
    if (this.lastKeptAtMs !== null && Math.abs(ts - this.lastKeptAtMs) < BURST_SECONDS * 1000) {
      return;
    }
    this.lastKeptAtMs = ts;
    if (!this.first) {
      this.first = candidate;
    }
    this.last = candidate;
    this.totalAssets += 1;

    const day = localDay(candidate.localDateTime);
    this.days.add(day);

    const key = placeKey(candidate);
    if (key) {
      const entry = this.placeCounts.get(key);
      if (entry) {
        entry.count += 1;
      } else {
        this.placeCounts.set(key, {
          place: { city: candidate.city, state: candidate.state, country: candidate.country },
          count: 1,
        });
      }
    }

    const bucket = this.keptByDay.get(day);
    if (bucket) {
      if (bucket.length < MAX_EVENT_ASSETS) {
        bucket.push(candidate);
      }
    } else if (this.keptByDay.size < MAX_EVENT_ASSETS) {
      this.keptByDay.set(day, [candidate]);
    }
  }

  finalize(): FinalizedEventStory<T> | null {
    if (!this.first || !this.last || this.totalAssets === 0) {
      return null;
    }

    const retained: T[] = [];
    for (const bucket of this.keptByDay.values()) {
      for (const candidate of bucket) {
        retained.push(candidate);
      }
    }
    const keptCandidates = diversifyByDay(retained, MAX_EVENT_ASSETS);

    let winner: { place: StoryPlace; count: number } | undefined;
    for (const entry of this.placeCounts.values()) {
      if (!winner || entry.count > winner.count) {
        winner = entry;
      }
    }

    return {
      story: {
        startDate: localDay(this.first.localDateTime),
        endDate: localDay(this.last.localDateTime),
        startAt: this.first.localDateTime,
        endAt: this.last.localDateTime,
        dayCount: this.days.size,
        place: winner?.place ?? null,
        assetIds: keptCandidates.map(({ id }) => id),
        totalAssets: this.totalAssets,
      },
      keptCandidates,
    };
  }
}

/**
 * Streaming trip detector for chronological paged scans (without landmarks). Never splits an open
 * run on page or slice boundaries and keeps O(MAX_EVENT_ASSETS^2) candidate memory regardless of
 * run length.
 */
export class BoundedEventStoryStream<T extends StoryCandidate> {
  private lastRaw: T | null = null;
  private current: BoundedStoryAccumulator<T> | null = null;

  push(candidate: T): FinalizedEventStory<T> | null {
    if (this.lastRaw && isEventSplit(this.lastRaw, candidate)) {
      const finished = this.finishCurrent();
      this.current = new BoundedStoryAccumulator<T>();
      this.current.add(candidate);
      this.lastRaw = candidate;
      return finished;
    }

    if (!this.current) {
      this.current = new BoundedStoryAccumulator<T>();
    }
    this.current.add(candidate);
    this.lastRaw = candidate;
    return null;
  }

  flush(): FinalizedEventStory<T> | null {
    const finished = this.finishCurrent();
    this.lastRaw = null;
    return finished;
  }

  private finishCurrent(): FinalizedEventStory<T> | null {
    const accumulator = this.current;
    this.current = null;
    if (!accumulator) {
      return null;
    }
    const result = accumulator.finalize();
    if (!result || result.story.dayCount < MIN_EVENT_DAYS || result.story.totalAssets < MIN_EVENT_ASSETS) {
      return null;
    }
    return result;
  }
}

/**
 * Streaming holiday detector for chronological paged scans. Retains bounded per-day state for at
 * most one open holiday window (<= 4 days) without discarding prefix candidates on large bursts.
 */
export class BoundedHolidayStoryStream<T extends StoryCandidate> {
  private readonly windowsByYear = new Map<number, Map<string, HolidayWindow>>();
  private openWindow: HolidayWindow | null = null;
  private current: BoundedStoryAccumulator<T> | null = null;

  push(candidate: T): FinalizedHolidayStory<T> | null {
    const day = localDay(candidate.localDateTime);
    const window = this.windowForDay(day);
    let finished: FinalizedHolidayStory<T> | null = null;

    if (this.openWindow && (!window || window.kind !== this.openWindow.kind || window.year !== this.openWindow.year)) {
      finished = this.finishCurrent();
    }

    if (window) {
      if (!this.openWindow) {
        this.openWindow = window;
        this.current = new BoundedStoryAccumulator<T>();
      }
      this.current!.add(candidate);
    }

    return finished;
  }

  flush(): FinalizedHolidayStory<T> | null {
    return this.finishCurrent();
  }

  private windowForDay(day: string): HolidayWindow | null {
    const year = Number(day.slice(0, 4));
    const monthDay = day.slice(5);
    // Jan 1–2 belong to the prior year's New Year's window (Dec 31 – Jan 2).
    const lookupYear = monthDay === '01-01' || monthDay === '01-02' ? year - 1 : year;
    let byDay = this.windowsByYear.get(lookupYear);
    if (!byDay) {
      byDay = new Map<string, HolidayWindow>();
      for (const window of holidayWindowsForYear(lookupYear)) {
        for (const windowDay of window.days) {
          byDay.set(windowDay, window);
        }
      }
      this.windowsByYear.set(lookupYear, byDay);
    }
    return byDay.get(day) ?? null;
  }

  private finishCurrent(): FinalizedHolidayStory<T> | null {
    const window = this.openWindow;
    const accumulator = this.current;
    this.openWindow = null;
    this.current = null;
    if (!window || !accumulator) {
      return null;
    }
    const result = accumulator.finalize();
    if (!result || result.story.totalAssets < MIN_HOLIDAY_ASSETS) {
      return null;
    }
    return {
      story: {
        ...result.story,
        holidayKind: window.kind,
        title: window.title,
      },
      keptCandidates: result.keptCandidates,
    };
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Pet stories (FL-58)                                                                          */
/* -------------------------------------------------------------------------------------------- */

/** a named pet needs at least this many confirmed photos in a month for a story about it */
export const MIN_PET_STORY_ASSETS = 5;

/** the most photos a pet story keeps, spread across the month's days */
export const MAX_PET_STORY_ASSETS = 40;

export type PetStoryCandidate = {
  petId: string;
  name: string;
  species: string;
  assetId: string;
  /** the asset's local wall clock, stored as a UTC instant */
  localDateTime: Date;
};

export type PetStoryGroup = {
  petId: string;
  name: string;
  species: string;
  /** the owner's local month, 'yyyy-MM' */
  month: string;
  /** confirmed photos of the pet that month, before the diversity pass */
  assetCount: number;
  assetIds: string[];
};

/**
 * One story per named pet per local month with enough confirmed photos. Only the owner's
 * confirmed observations reach this (the query sees nothing else), and a pet without a name has no
 * story: "Moments with" needs someone to be with. Photos are spread across the month's days.
 */
export const groupPetStories = (candidates: PetStoryCandidate[]): PetStoryGroup[] => {
  const byPet = new Map<string, { month: string; rows: PetStoryCandidate[] }>();
  for (const candidate of candidates) {
    if (!candidate.name.trim()) {
      continue;
    }
    const month = DateTime.fromJSDate(candidate.localDateTime, { zone: 'utc' }).toFormat('yyyy-MM');
    const key = `${candidate.petId}:${month}`;
    const entry = byPet.get(key) ?? { month, rows: [] };
    entry.rows.push(candidate);
    byPet.set(key, entry);
  }

  const stories: PetStoryGroup[] = [];
  for (const { month, rows } of byPet.values()) {
    const unique = new Map(rows.map((row) => [row.assetId, row]))
      .values()
      .toArray()
      .sort((a, b) => a.localDateTime.getTime() - b.localDateTime.getTime() || a.assetId.localeCompare(b.assetId));
    if (unique.length < MIN_PET_STORY_ASSETS) {
      continue;
    }
    const kept = diversifyByDay(
      unique.map((row) => ({
        id: row.assetId,
        localDateTime: row.localDateTime,
        city: null,
        state: null,
        country: null,
      })),
      MAX_PET_STORY_ASSETS,
    );
    const [first] = unique;
    stories.push({
      petId: first.petId,
      name: first.name.trim(),
      species: first.species,
      month,
      assetCount: unique.length,
      assetIds: kept.map(({ id }) => id),
    });
  }

  return stories.sort((a, b) => a.month.localeCompare(b.month) || a.petId.localeCompare(b.petId));
};
