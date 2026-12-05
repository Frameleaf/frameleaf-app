import type { AssetResponseDto, MetadataSearchDto } from '@frameleaf/sdk';
import { placeNames } from '$lib/utils/place-names';

/**
 * The Places tree (FL-51), a port of the prototype's `placesTree` (`discovery-data.mjs:398-474`)
 * over the real places data: `GET /search/cities` gives one representative photo per city with its
 * state, country and coordinates, and `GET /search/cities/counts` how many photos and videos each
 * city holds (same owners and privacy rules). Countries hold states, states hold cities; every
 * level is ordered by its item count, then by name, and knows the search it opens.
 *
 * A place with no country is grouped under "Unknown country" and opens the search for items with no
 * country; a state-less city sits under "Other" in its country.
 *
 * FL-987: `name` is in the viewer's language when the server sent translations; ids, grouping and the
 * searches stay on the stored English names, and `englishName` keeps the box matching what was typed in English.
 */
export type PlaceCity = {
  id: string;
  name: string;
  englishName: string;
  count: number;
  /** the representative photo the places endpoint returned for the city */
  coverId: string;
  latitude: number | null;
  longitude: number | null;
  query: MetadataSearchDto;
};

export type PlaceState = {
  id: string;
  name: string;
  englishName: string;
  count: number;
  cities: PlaceCity[];
  query: MetadataSearchDto;
};

export type PlaceCountry = {
  id: string;
  name: string;
  englishName: string;
  count: number;
  states: PlaceState[];
  query: MetadataSearchDto;
};

export type PlacesTree = {
  countries: PlaceCountry[];
  /** every city, most items first, for the ungrouped grid */
  cities: PlaceCity[];
  /** items in all listed places */
  total: number;
};

const byCount = <T extends { count: number; name: string }>(a: T, b: T) =>
  b.count - a.count || a.name.localeCompare(b.name);

const located = (value: number | null | undefined): value is number => typeof value === 'number';

export const buildPlacesTree = (
  places: AssetResponseDto[],
  counts: Map<string, number>,
  labels: { unknownCountry: string; unknownState: string },
): PlacesTree => {
  const countries = new Map<
    string,
    {
      country: string | null;
      countryName: string | null;
      states: Map<string, PlaceCity[]>;
      stateNames: Map<string, string>;
    }
  >();

  for (const place of places) {
    const city = place.exifInfo?.city;
    if (!city) {
      continue;
    }
    const country = place.exifInfo?.country ?? null;
    const state = place.exifInfo?.state ?? null;
    const shown = placeNames(place.exifInfo);
    const countryKey = country ?? '';
    if (!countries.has(countryKey)) {
      countries.set(countryKey, { country, countryName: null, states: new Map(), stateNames: new Map() });
    }
    const entry = countries.get(countryKey)!;
    // the first city with a translation names its country and state
    if (country && shown.country && (!entry.countryName || entry.countryName === country)) {
      entry.countryName = shown.country;
    }
    const states = entry.states;
    const stateKey = state ?? '';
    if (!states.has(stateKey)) {
      states.set(stateKey, []);
    }
    if (state && shown.state && (entry.stateNames.get(stateKey) ?? state) === state) {
      entry.stateNames.set(stateKey, shown.state);
    }
    states.get(stateKey)!.push({
      id: `city:${countryKey}:${stateKey}:${city}`,
      name: shown.city ?? city,
      englishName: city,
      // the counts endpoint counts videos too; a city it has not counted still has this photo
      count: Math.max(counts.get(city) ?? 1, 1),
      coverId: place.id,
      latitude: located(place.exifInfo?.latitude) ? place.exifInfo!.latitude! : null,
      longitude: located(place.exifInfo?.longitude) ? place.exifInfo!.longitude! : null,
      query: { city },
    });
  }

  const tree = [...countries.values()].map(({ country, countryName, states, stateNames }): PlaceCountry => {
    const children = [...states]
      .map(([stateKey, cities]): PlaceState => {
        const sorted = [...cities].sort(byCount);
        return {
          id: `state:${country ?? ''}:${stateKey}`,
          name: stateNames.get(stateKey) ?? (stateKey || labels.unknownState),
          englishName: stateKey || labels.unknownState,
          count: sorted.reduce((sum, city) => sum + city.count, 0),
          cities: sorted,
          query: stateKey ? { state: stateKey, country } : { country, state: null },
        };
      })
      .sort(byCount);
    return {
      id: `country:${country ?? ''}`,
      name: countryName ?? country ?? labels.unknownCountry,
      englishName: country ?? labels.unknownCountry,
      count: children.reduce((sum, state) => sum + state.count, 0),
      states: children,
      query: { country },
    };
  });

  const countriesSorted = [...tree].sort(byCount);
  return {
    countries: countriesSorted,
    cities: countriesSorted.flatMap((country) => country.states.flatMap((state) => state.cities)).sort(byCount),
    total: countriesSorted.reduce((sum, country) => sum + country.count, 0),
  };
};

/**
 * The search box (`Places.jsx:53-66`): a city stays when its own name, its state's or its country's
 * matches; states and countries with nothing left drop out. Matching ignores case and accents.
 */
export const filterPlacesTree = (
  tree: PlacesTree,
  query: string,
  /** FL-354: a state also stays when something else filed under it matches (a landmark by name). */
  keepState: (stateId: string) => boolean = () => false,
): PlacesTree => {
  const needle = normalize(query.trim());
  if (!needle) {
    return tree;
  }
  const matches = (place: { name: string; englishName: string }) =>
    normalize(place.name).includes(needle) || normalize(place.englishName).includes(needle);
  const countries = tree.countries
    .map((country) => ({
      ...country,
      states: country.states
        .map((state) => ({
          ...state,
          cities: state.cities.filter((city) => matches(city) || matches(state) || matches(country)),
        }))
        .filter((state) => state.cities.length > 0 || keepState(state.id)),
    }))
    .filter((country) => country.states.length > 0);
  return {
    countries,
    cities: tree.cities.filter((city) => matches(city)),
    total: tree.total,
  };
};

/** Whether a place name matches what was typed in the search box: case and accents are ignored. */
export const placeNameMatches = (name: string, query: string) => normalize(name).includes(normalize(query.trim()));

const normalize = (value: string) =>
  value
    .normalize('NFKD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase();

/**
 * The state card's small map (`Places.jsx:141-145`, an offline stylised base): each located city as
 * a dot in the card's own frame, projected equirectangularly over the cities' padded bounds, sized
 * by its count. No tiles are fetched.
 */
export const stateMapDots = (cities: PlaceCity[], width: number, height: number, padding = 24) => {
  const points = cities.filter(
    (city): city is PlaceCity & { latitude: number; longitude: number } =>
      city.latitude !== null && city.longitude !== null,
  );
  if (points.length === 0) {
    return [];
  }
  const lats = points.map((point) => point.latitude);
  const lons = points.map((point) => point.longitude);
  const [minLat, maxLat] = [Math.min(...lats), Math.max(...lats)];
  const [minLon, maxLon] = [Math.min(...lons), Math.max(...lons)];
  const spanLat = Math.max(maxLat - minLat, 0.5);
  const spanLon = Math.max(maxLon - minLon, 0.5);
  const scale = Math.min((width - padding * 2) / spanLon, (height - padding * 2) / spanLat);
  const centreLat = (minLat + maxLat) / 2;
  const centreLon = (minLon + maxLon) / 2;
  const most = Math.max(...points.map((point) => point.count));
  return points.map((point) => ({
    id: point.id,
    x: width / 2 + (point.longitude - centreLon) * scale,
    y: height / 2 - (point.latitude - centreLat) * scale,
    r: 4 + 6 * Math.sqrt(point.count / most),
  }));
};
