/** A photo that may ride the ribbon in the holiday message (FL-2415). */
export type HolidayCandidate = {
  id: string;
  /** When and where it was taken: the local time, held as UTC. */
  localDateTime: Date;
  /** 0 December 25, 1 December 24, 2 the rest of December 20 to 31, 3 the past year. */
  tier: number;
  /** Favorite, star rating, children, people and the Best Photos score, added up. */
  merit: number;
};

export const HOLIDAY_PHOTO_COUNT = 7;
/** Fewer than this look lonely on the ribbon, so none are shown and the card's own artwork is used. */
const HOLIDAY_PHOTO_MINIMUM = 3;
/** Photos closer together than this are the same moment. */
const SAME_MOMENT_MS = 10 * 60 * 1000;
/** What each photo already taken from a year costs the next one from it, so the years are spread out. */
const SAME_YEAR_COST = 1.5;

/** The best candidates, nearest to December 25 first and spread over the years; returned oldest first. */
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
  return chosen.length < HOLIDAY_PHOTO_MINIMUM
    ? []
    : chosen.sort((a, b) => a.localDateTime.getTime() - b.localDateTime.getTime());
};
