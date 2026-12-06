import type { ExifResponseDto } from '@frameleaf/sdk';

export type PlaceNames = { city: string | null; state: string | null; country: string | null };

type PlaceNamesSource = Pick<ExifResponseDto, 'city' | 'state' | 'country' | 'placeNamesLocalized'>;

/**
 * FL-987: the city, state and country to show for a photo, in the viewer's language when the server sent
 * translations (`placeNamesLocalized`), else the stored English names. Each part falls back on its own, so a
 * city with no translation still shows its English name beside a translated country.
 *
 * Display only: searches, filters and grouping keys keep using `exifInfo.city/state/country`, which stay English.
 */
export const placeNames = (exif: Partial<PlaceNamesSource> | null | undefined): PlaceNames => {
  const localized = exif?.placeNamesLocalized;
  return {
    city: localized?.city || exif?.city || null,
    state: localized?.state || exif?.state || null,
    country: localized?.country || exif?.country || null,
  };
};

/** City, state and country as one line in the viewer's language, skipping the parts the asset does not carry. */
export const placeNamesLine = (exif: Partial<PlaceNamesSource> | null | undefined): string => {
  const { city, state, country } = placeNames(exif);
  return [city, state, country].filter(Boolean).join(', ');
};
