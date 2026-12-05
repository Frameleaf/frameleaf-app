import { describe, expect, it } from 'vitest';
import { placeNames, placeNamesLine } from '$lib/utils/place-names';

describe('place names in the viewer’s language (FL-987)', () => {
  const munich = { city: 'Munich', state: 'Bavaria', country: 'Germany' };

  it('shows the translated names when the server sent them', () => {
    const exif = {
      ...munich,
      placeNamesLocalized: { city: 'München', state: 'Bayern', country: 'Deutschland', lang: 'de' },
    };
    expect(placeNames(exif)).toEqual({ city: 'München', state: 'Bayern', country: 'Deutschland' });
    expect(placeNamesLine(exif)).toBe('München, Bayern, Deutschland');
  });

  it('keeps the English names when there is no translation', () => {
    expect(placeNames(munich)).toEqual(munich);
    expect(placeNames({ ...munich, placeNamesLocalized: null })).toEqual(munich);
  });

  it('falls back to English part by part', () => {
    const exif = { ...munich, placeNamesLocalized: { city: null, state: '', country: 'Deutschland', lang: 'de' } };
    expect(placeNamesLine(exif)).toBe('Munich, Bavaria, Deutschland');
  });

  it('skips the parts a photo does not carry', () => {
    expect(placeNamesLine({ city: null, state: null, country: 'Japan' })).toBe('Japan');
    expect(placeNamesLine(undefined)).toBe('');
    expect(placeNames(null)).toEqual({ city: null, state: null, country: null });
  });
});
