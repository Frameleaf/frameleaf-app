/**
 * FL-1054: the name, day and place of a video a person or scene result points at, from the fields the
 * result carries.
 */
import { DateTime } from 'luxon';
import { formatLuxon } from '$lib/frameleaf/date-format';

type VideoFacts = { originalFileName: string; fileCreatedAt: string; city: string | null };

/** "Jul 4 · Banff": the day (with its year when that is not this year) and the place. */
export const videoWhere = ({ fileCreatedAt, city }: VideoFacts, locale: string | undefined) => {
  const taken = DateTime.fromISO(fileCreatedAt);
  const day = taken.isValid
    ? formatLuxon(
        taken,
        { month: 'short', day: 'numeric', ...(taken.year !== DateTime.now().year && { year: 'numeric' }) },
        locale,
      )
    : '';
  return [day, city].filter(Boolean).join(' · ');
};

/** The video's name without its extension: "Lake morning". */
export const videoTitle = ({ originalFileName }: Pick<VideoFacts, 'originalFileName'>) =>
  originalFileName.replace(/\.\w+$/, '');
