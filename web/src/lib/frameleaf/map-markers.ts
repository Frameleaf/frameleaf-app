import { AssetTypeEnum, type MapClusterResponseDto, type MapMarkerResponseDto } from '@frameleaf/sdk';
import { captureDayLabel } from '$lib/frameleaf/explore';
import type { MapArea } from '$lib/frameleaf/map-settings';
import { placeNames } from '$lib/utils/place-names';

/**
 * What the Map screen says about one located item (FL-51, prototype `MapView.jsx` hover card and
 * "In view" rows): its file name, the recorded capture day, its place and whether it is a video.
 * Markers only carry the name, day and type where the viewer may see the item's details; without
 * them the place (or nothing) stands in, never a guess.
 */
export type MarkerDetail = {
  /** the file name, or null when the marker does not carry one */
  name: string | null;
  /** `yyyy-MM-dd` of the recorded local capture day, or null */
  day: string | null;
  /** "City, Country" (or "State, Country"), or '' when unknown */
  place: string;
  /** the city alone, for the list rows */
  city: string | null;
  video: boolean;
};

/** FL-987: in the viewer's language when the server sent translations, else the stored English names. */
export const markerPlace = (
  marker: Pick<MapMarkerResponseDto, 'city' | 'state' | 'country' | 'placeNamesLocalized'>,
): string => {
  const { city, state, country } = placeNames(marker);
  return [city ?? state, country].filter(Boolean).join(', ');
};

export const markerDetail = (marker: MapMarkerResponseDto): MarkerDetail => ({
  name: marker.originalFileName?.trim() || null,
  day: marker.localDateTime ? captureDayLabel({ localDateTime: marker.localDateTime }) : null,
  place: markerPlace(marker),
  city: placeNames(marker).city,
  video: marker.type === AssetTypeEnum.Video,
});

/**
 * The hover card's second line (`MapView.jsx:654-656`): for one item its day and place, for a
 * bubble its place or, without one, its coordinates.
 */
export const markerCardLine = (detail: MarkerDetail) => [detail.day, detail.place].filter(Boolean).join(' · ');

/** An "In view" row's second line (`MapView.jsx:814-817`): day · city, and "Video" for a video. */
export const markerRowLine = (detail: MarkerDetail, videoLabel: string) =>
  [detail.day, detail.city, detail.video ? videoLabel : null].filter(Boolean).join(' · ');

/**
 * One point the map groups into bubbles (FL-1214): a located item, or a cell of `count` items that
 * the server grouped for the zoom it was asked about. Only an item carries its marker.
 */
export type MapPoint = {
  id: string;
  lat: number;
  lon: number;
  count: number;
  videos: number;
  place: string;
  marker?: MapMarkerResponseDto;
  /** For a grouped cell, the area its items cover. */
  extent?: MapArea;
};

export const markerPoint = (marker: MapMarkerResponseDto): MapPoint => ({
  id: marker.id,
  lat: marker.lat,
  lon: marker.lon,
  count: 1,
  videos: marker.type === AssetTypeEnum.Video ? 1 : 0,
  place: markerPlace(marker),
  marker,
});

export const clusterPoint = (cluster: MapClusterResponseDto): MapPoint => ({
  id: cluster.id,
  lat: cluster.lat,
  lon: cluster.lon,
  count: cluster.count,
  videos: cluster.videos,
  place: markerPlace(cluster),
  extent: { west: cluster.west, south: cluster.south, east: cluster.east, north: cluster.north },
});

/**
 * The items the viewer steps through when one is opened from the map (V-17): the "In view" rows, or,
 * when they do not hold it yet (FL-1214: a grouped view reads its rows a page at a time, only while
 * the list is open), the single items in view, newest first as the server sends them.
 */
export const openingOrder = (id: string, rows: Pick<MapMarkerResponseDto, 'id'>[], points: MapPoint[]) => {
  const listed = rows.map((row) => row.id);
  return listed.includes(id) ? listed : points.flatMap((point) => (point.marker ? [point.id] : []));
};

/** The legend's photo and video counts for what is in view (`MapView.jsx:363-367`), and their sum. */
export const pointCounts = (points: Pick<MapPoint, 'count' | 'videos'>[]) => {
  let items = 0;
  let videos = 0;
  for (const point of points) {
    items += point.count;
    videos += point.videos;
  }
  return { items, photos: items - videos, videos };
};
