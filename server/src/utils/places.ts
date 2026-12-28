import { distanceMeters } from 'src/utils/named-place.js';

type LonLat = [number, number];

/**
 * What people call home, in the languages Frameleaf speaks: the first example the "name a place" box gives in each
 * (`frameleaf_named_places_name_placeholder`).
 */
const HOME_NAMES = new Set(
  [
    'Home',
    'المنزل',
    'বাড়ি',
    'Hjemme',
    'Zuhause',
    'Casa',
    'خانه',
    'Bahay',
    'Maison',
    'घर',
    'Rumah',
    '自宅',
    '집',
    'Thuis',
    'Dom',
    'Дом',
    'Hemma',
    'Nyumbani',
    'வீடு',
    'ఇల్లు',
    'บ้าน',
    'Ev',
    'گھر',
    'Nhà riêng',
    '家',
    '住家',
  ].map((name) => name.normalize('NFC').toLowerCase()),
);

export const isHomeName = (name: string) => HOME_NAMES.has(name.trim().normalize('NFC').toLowerCase());

/** The squared distance from a point to a line, in the units of its coordinates. */
const toLine = ([x, y]: LonLat, [ax, ay]: LonLat, [bx, by]: LonLat) => {
  const dx = bx - ax;
  const dy = by - ay;
  const along = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return (x - ax - along * dx) ** 2 + (y - ay - along * dy) ** 2;
};

/** A closed ring with the points that move it less than `tolerance` (in degrees) left out (Douglas-Peucker). */
export const simplifyRing = (ring: LonLat[], tolerance: number): LonLat[] => {
  const keep = new Set([0, ring.length - 1]);
  const open: [number, number][] = [[0, ring.length - 1]];
  for (let span = open.pop(); span; span = open.pop()) {
    const [from, to] = span;
    let farthest = -1;
    let most = tolerance ** 2;
    for (let index = from + 1; index < to; index++) {
      const off = toLine(ring[index], ring[from], ring[to]);
      if (off > most) {
        most = off;
        farthest = index;
      }
    }
    if (farthest !== -1) {
      keep.add(farthest);
      open.push([from, farthest], [farthest, to]);
    }
  }
  return ring.filter((_, index) => keep.has(index));
};

/** Metres from a point to an attraction: to the nearest edge of its outline, or of its circle when it has none. */
export const metersToPlace = (
  point: { latitude: number; longitude: number },
  place: { latitude: number; longitude: number; radiusM: number; areas: LonLat[][] },
) => {
  if (place.areas.length === 0) {
    return Math.max(0, distanceMeters(point, place) - place.radiusM);
  }
  // flat around the point, which is near enough for a distance worth telling
  const metresPerDegree = 111_320;
  const narrow = Math.cos((point.latitude * Math.PI) / 180);
  let nearest = Infinity;
  for (const ring of place.areas) {
    const flat = ring.map(([lon, lat]): LonLat => {
      const turn = lon - point.longitude;
      const across = turn > 180 ? turn - 360 : turn < -180 ? turn + 360 : turn;
      return [across * narrow * metresPerDegree, (lat - point.latitude) * metresPerDegree];
    });
    for (let index = 1; index < flat.length; index++) {
      nearest = Math.min(nearest, toLine([0, 0], flat[index - 1], flat[index]));
    }
  }
  return Math.sqrt(nearest);
};

/** Days with no more than this between them are one visit. */
export const VISIT_GAP_DAYS = 2;

export type PlaceVisit = { startDate: string; endDate: string; assetCount: number; assetIds: string[] };

/** The visits a place's days make, newest first. `days` is in order. */
export const groupVisits = (
  days: { day: string; count: number; assetIds: string[] }[],
  previews: number,
): PlaceVisit[] => {
  const visits: PlaceVisit[] = [];
  for (const { day, count, assetIds } of days) {
    const open = visits.at(-1);
    if (open && Date.parse(day) - Date.parse(open.endDate) <= VISIT_GAP_DAYS * 86_400_000) {
      open.endDate = day;
      open.assetCount += count;
      open.assetIds = [...open.assetIds, ...assetIds].slice(0, previews);
    } else {
      visits.push({ startDate: day, endDate: day, assetCount: count, assetIds: assetIds.slice(0, previews) });
    }
  }
  return visits.toReversed();
};

export type TripPhoto = {
  id: string;
  localDateTime: Date | string;
  latitude: number;
  longitude: number;
  city: string | null;
  state: string | null;
  country: string | null;
  score: number | null;
};

const placeOf = ({ city, state, country }: TripPhoto) => [city, state, country].join('|');

/**
 * A trip's photos, in order, as the places it went through; one it came back to is there twice. Photos of the same
 * moment stay in the place the trip is already in.
 */
export const groupTripStops = <T extends TripPhoto>(photos: T[]): T[][] => {
  const stops: T[][] = [];
  const left = [...photos];
  while (left.length > 0) {
    const here = stops.at(-1);
    const moment = new Date(left[0].localDateTime).getTime();
    const same = here
      ? left.findIndex(
          (photo) => new Date(photo.localDateTime).getTime() === moment && placeOf(photo) === placeOf(here[0]),
        )
      : -1;
    const [photo] = left.splice(Math.max(0, same), 1);
    if (here && same !== -1) {
      here.push(photo);
    } else {
      stops.push([photo]);
    }
  }
  return stops;
};
