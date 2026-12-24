import { join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';

export type HolidayPhoto = {
  id: string;
  /** The middle of the faces in it, as a part of its width and height; null without any. */
  x: number | null;
  y: number | null;
};

/** The message as prepared for one account: enhanced copies of these photos wait at `holidayPhotoPath`. */
export type HolidayShow = {
  /** The year of the December 15 that began the season it was prepared for. */
  season: number;
  /** When it was prepared, in milliseconds: part of the photos' address, so a new preparation is fetched anew. */
  version: number;
  /** Best first; empty when there are too few. */
  photos: ShownPhoto[];
  lines: Partial<Record<HolidayLine, ShownPhoto>>;
  /** Photos the owner chose instead, by place. They outlast a new preparation in the same season. */
  picks?: Partial<Record<string, ShownPhoto>>;
  /** Visual search did not answer, so photos for the lines are still to be found: the next start tries again. */
  unfinished?: boolean;
};
export type ShownPhoto = { id: string; x: number; y: number };

/** A season begins on December 15, and lasts until the next one. */
export const holidaySeason = (now = new Date()) =>
  now.getMonth() === 11 && now.getDate() >= 15 ? now.getFullYear() : now.getFullYear() - 1;

export const holidayFolder = (ownerId: string) =>
  join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), 'holiday-message');
export const holidayPhotoPath = (ownerId: string, assetId: string) => join(holidayFolder(ownerId), `${assetId}.jpg`);

/** People, pets and `MM-DD` dates the owner asked memories to show less of. */
export type HolidayExclusions = { personIds: string[]; petIds: string[]; dates: string[] };

/** A photo that may appear in the holiday message (FL-2415). */
export type HolidayCandidate = HolidayPhoto & {
  /** When and where it was taken: the local time, held as UTC. */
  localDateTime: Date;
  /** 0 December 25, 1 December 24, 2 the rest of December 20 to 31, 3 the past year. */
  tier: number;
  /** Favorite, star rating, children, people and the Best Photos score, added up. */
  merit: number;
};

export const HOLIDAY_PHOTO_COUNT = 20;
/** Fewer than this look lonely, so none are shown and the card's own artwork is used. */
export const HOLIDAY_PHOTO_MINIMUM = 3;
/** Photos closer together than this are the same moment. */
const SAME_MOMENT_MS = 10 * 60 * 1000;
/** What each photo already taken from a year costs the next one from it, so the years are spread out. */
const SAME_YEAR_COST = 1.5;

/** The best candidates, nearest to December 25 first and spread over the years; returned best first. */
export const pickHolidayPhotos = (candidates: HolidayCandidate[]): HolidayCandidate[] => {
  const chosen: HolidayCandidate[] = [];
  for (const tier of [0, 1, 2, 3]) {
    let left = candidates.filter((candidate) => candidate.tier === tier);
    while (chosen.length < HOLIDAY_PHOTO_COUNT) {
      left = left.filter((photo) =>
        chosen.every(
          (other) => Math.abs(other.localDateTime.getTime() - photo.localDateTime.getTime()) >= SAME_MOMENT_MS,
        ),
      );
      if (left.length === 0) {
        break;
      }
      const worth = (photo: HolidayCandidate) =>
        photo.merit -
        SAME_YEAR_COST *
          chosen.filter((other) => other.localDateTime.getUTCFullYear() === photo.localDateTime.getUTCFullYear())
            .length;
      let best = left[0];
      for (const photo of left) {
        if (worth(photo) > worth(best)) {
          best = photo;
        }
      }
      chosen.push(best);
    }
  }
  return chosen.length < HOLIDAY_PHOTO_MINIMUM ? [] : chosen;
};

/**
 * Lines of the poem that name something a library may hold, as the visual search model is asked for it. Nobody is
 * looked for asleep: that would also find hospital beds and funerals.
 */
export const HOLIDAY_LINES = {
  snowman: { phrase: 'a photo of a snowman', leastMerit: 0 },
  sleigh: { phrase: 'a photo of people sledding in the snow', leastMerit: 0 },
  cookies: { phrase: 'a photo of a plate of Christmas cookies', leastMerit: 0 },
  pajamas: { phrase: 'a photo of children in pajamas', leastMerit: 1 },
  grandma: { phrase: 'a photo of a grandmother laughing', leastMerit: 3 },
} as const;
export type HolidayLine = keyof typeof HOLIDAY_LINES;

/** Every line with a photo of its own. The last two are never looked for, but the owner may choose them. */
export const HOLIDAY_LINE_PLACES = ['snowman', 'sleigh', 'cookies', 'pajamas', 'grandma', 'dad', 'moments'] as const;
/** Where a photo appears: on one of the lines, or its number among `photos`. */
export const HOLIDAY_PLACES = [
  ...HOLIDAY_LINE_PLACES,
  ...Array.from({ length: HOLIDAY_PHOTO_COUNT }, (_, index) => String(index)),
];
