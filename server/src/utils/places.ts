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

/** The place a photo is named after, empty without any name. */
const placeOf = ({ city, state, country }: TripPhoto) =>
  city || state || country ? JSON.stringify([city || null, state || null, country || null]) : '';

/** Photos without a place name, as with reverse geocoding off, are at one stop while each is this near the last. */
const UNNAMED_STOP_METERS = 25_000;

/**
 * A trip's photos, in order, as the places it went through; one it came back to is there twice. Photos of the same
 * moment stay in the place the trip is already in.
 */
export const groupTripStops = <T extends TripPhoto>(photos: T[]): T[][] => {
  const stops: T[][] = [];
  const time = (photo: T) => new Date(photo.localDateTime).getTime();
  /** Adds a photo without a place name to the newest of `near` that is near enough. */
  const joins = (photo: T, near: T[][]) => {
    const stop = near.findLast(
      (stop) => placeOf(stop[0]) === '' && distanceMeters(photo, stop.at(-1)!) <= UNNAMED_STOP_METERS,
    );
    stop?.push(photo);
    return stop !== undefined;
  };
  for (let from = 0, to = 0; from < photos.length; from = to) {
    while (to < photos.length && time(photos[to]) === time(photos[from])) {
      to++;
    }
    const places = Map.groupBy(photos.slice(from, to), placeOf);
    const here = stops.at(-1);
    const current = here && placeOf(here[0]);
    const staying = current === undefined ? undefined : places.get(current);
    if (here && current && staying) {
      for (const photo of staying) {
        here.push(photo);
      }
      places.delete(current);
    } else if (staying) {
      places.set(
        '',
        staying.filter((photo) => !joins(photo, [here!])),
      );
    }
    for (const [place, group] of places) {
      if (place) {
        stops.push(group);
        continue;
      }
      const near = here ? [here] : [];
      for (const photo of group) {
        // ponytail: only the last 50 stops of the moment are looked at; a spatial grid would find any of them
        if (!joins(photo, near.slice(-50))) {
          const stop = [photo];
          near.push(stop);
          stops.push(stop);
        }
      }
    }
  }
  return stops;
};
