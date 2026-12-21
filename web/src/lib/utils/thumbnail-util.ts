import { t } from 'svelte-i18n';
import { derived, get } from 'svelte/store';
import { formatDate } from '$lib/frameleaf/date-format';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { locale } from '$lib/stores/preferences.store';
import { fromTimelinePlainDateTime } from '$lib/utils/timeline-util';

const LONG_DATE_OPTIONS: Intl.DateTimeFormatOptions = { dateStyle: 'long' };
const PEOPLE_KEY_SUFFIXES = ['', '_1_person', '_2_people', '_3_people', '_4_or_more_people'] as const;

export const getAltText = derived(t, ($t) => {
  return (asset: TimelineAsset): string => {
    // Format in the local zone matching fromTimelinePlainDateTime so dates west of UTC stay on the capture day (LIB-01).
    const jsDate = fromTimelinePlainDateTime(asset.localDateTime).toJSDate();
    const activeLocale = get(locale);
    const formattedDate = Number.isNaN(jsDate.getTime())
      ? 'Invalid Date'
      : formatDate(jsDate, LONG_DATE_OPTIONS, activeLocale);

    const hasLocation = Boolean(asset.city && asset.country);
    const people = asset.people;
    const peopleCount = people?.length ?? 0;
    const suffix = PEOPLE_KEY_SUFFIXES[Math.min(peopleCount, 4)];
    const messageKey = `image_alt_text_date${hasLocation ? '_place' : ''}${suffix}` as Parameters<typeof $t>[0];

    return $t(messageKey, {
      values: {
        date: formattedDate,
        city: asset.city,
        country: asset.country,
        person1: people?.[0],
        person2: people?.[1],
        person3: people?.[2],
        isVideo: asset.isVideo,
        additionalCount: peopleCount > 3 ? peopleCount - 2 : 0,
      },
    });
  };
});
