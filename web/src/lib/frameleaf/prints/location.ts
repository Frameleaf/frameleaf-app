import { reverseGeocode } from '@frameleaf/sdk';

/** The server's own offline map names these differently from the store. */
const ALSO: Record<string, string> = { US: 'United States of America' };

const TIMEOUT = 10_000;
const position = () =>
  new Promise<GeolocationPosition>((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: TIMEOUT, maximumAge: 600_000 }),
  );
const roughly = (degrees: number) => Math.round(degrees * 10) / 10;

/**
 * The country this browser is in, out of those the store delivers to: its code, `elsewhere` for another country, or
 * `unknown` when it was refused, took too long or can't be told. The position is rounded to about 10 km, goes only to
 * this person's own server and is kept nowhere. A browser has no location on plain http.
 */
export async function locateCountry(countries: { code: string; name: string }[]): Promise<string> {
  if (!globalThis.isSecureContext || !('geolocation' in navigator)) {
    return 'unknown';
  }
  try {
    const { coords } = await position();
    const [place] = await reverseGeocode(
      { lat: roughly(coords.latitude), lon: roughly(coords.longitude) },
      { signal: AbortSignal.timeout(TIMEOUT) },
    );
    if (!place?.country) {
      return 'unknown';
    }
    const english = new Intl.DisplayNames('en', { type: 'region' });
    return (
      countries.find(({ code, name }) => [name, english.of(code), ALSO[code]].includes(place.country!))?.code ??
      'elsewhere'
    );
  } catch {
    return 'unknown';
  }
}
