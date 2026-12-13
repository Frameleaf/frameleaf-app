import type { TakeoutMetadata, TakeoutSidecarCandidate } from 'src/utils/takeout.js';

/**
 * Flickr account exports (FL-1045), kept free of the database and the filesystem so the rules can be
 * read and tested on their own.
 *
 * Flickr hands an account over as ZIP parts. Photo parts hold the originals, named
 * `<title>_<photo id>_o.<ext>`; metadata parts hold one `photo_<photo id>.json` per photo and an
 * `albums.json`. A photo and its JSON are rarely in the same part, so everything here joins by the
 * photo id and never by the part or folder a file arrived in.
 *
 * Field names and value shapes differ between export versions. Everything is read best-effort: a
 * missing, extra or odd-typed field is skipped, and no export is refused for its version.
 *
 * What a photo becomes:
 *
 * - **Title and description.** The library keeps one description per photo and no separate title, so
 *   the description is Flickr's description, or the photo's Flickr title when it has no description.
 * - **Tags** become tags; a tag the library already has by that name is reused.
 * - **Albums** become albums, by title. A photo can be in several.
 * - **Location** only when Flickr recorded one.
 * - **Date taken** only for a file that carries no date of its own (the importer checks the file).
 *   Flickr records it as the camera's wall time without a zone; it is kept as that time in UTC.
 * - **Privacy.** A photo Flickr lists as anything other than public is marked private. It is imported
 *   as a normal photo unless the owner asks for private photos to go into Locked. A photo whose JSON
 *   says nothing about privacy is not marked. A photo with no readable JSON (missing, unreadable, or
 *   too large to read) cannot be shown to be public, so when the owner asks for private photos to go
 *   into Locked it goes into Locked as well (the import fails closed).
 */

/** One album from `albums.json`. */
export type FlickrAlbum = { id?: string; title: string; photos: string[] };

/** What the scan keeps for a staged `photo_<id>.json`: its metadata, and how it joins. */
export type FlickrStagedPhoto = TakeoutMetadata & {
  flickr: { photoId: string; albums: string[]; albumIds: string[] };
};
/** What the scan keeps for a staged `albums.json`. */
export type FlickrStagedAlbums = { title: string; flickr: { albumIndex: FlickrAlbum[] } };
export type FlickrStaged = FlickrStagedPhoto | FlickrStagedAlbums;

const MAX_TAGS = 500;
const MAX_ALBUMS_PER_PHOTO = 500;

/** A JSON file of the export that carries a photo's details or the album lists, which the join reads. */
export const isFlickrDetailsJson = (fileName: string) =>
  /^photo_\d+\.json$/iu.test(fileName) || /^albums(?:[_-]?part[_-]?\d+)?\.json$/iu.test(fileName);

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** A string or number as trimmed text; anything else is not text. */
const text = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== 'string') {
    return;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];

const photoIdOf = (value: unknown): string | undefined => {
  const id = text(value);
  return id && /^\d{1,32}$/u.test(id) && !/^0+$/u.test(id) ? id : undefined;
};

/**
 * Flickr's date taken as an instant. `2019-05-04 13:22:10` is the camera's wall time and is read as
 * UTC; a bare number is seconds (or milliseconds) since 1970. Flickr's "unknown" (`0000-00-00 …`)
 * and anything else unreadable is no date.
 */
export function parseFlickrDate(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) {
    return;
  }
  if (/^\d{9,13}$/u.test(raw)) {
    const date = new Date(raw.length > 11 ? Number(raw) : Number(raw) * 1000);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/u);
  if (!match) {
    return;
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map((part) => (part ? Number(part) : 0));
  if (year < 1800 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // February 31 would roll into March: not a date Flickr could have meant.
  return date.getUTCMonth() === month - 1 ? date.toISOString() : undefined;
}

const coordinate = (value: unknown): number | undefined => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  return typeof value === 'string' && /^\s*[+-]?\d+(?:\.\d+)?\s*$/u.test(value) ? Number(value) : undefined;
};

/**
 * Where Flickr placed the photo. `geo` is a list or a single object; its values are numbers or
 * strings, in degrees or, in some export versions, whole numbers of millionths of a degree. A pair
 * that cannot be degrees as written and is whole is read as millionths. No place, or 0,0, is none.
 */
export function parseFlickrGeo(value: unknown): { latitude: number; longitude: number } | undefined {
  for (const entry of list(value)) {
    const geo = record(entry);
    if (!geo) {
      continue;
    }
    let latitude = coordinate(geo.latitude ?? geo.lat);
    let longitude = coordinate(geo.longitude ?? geo.lng ?? geo.lon);
    if (latitude === undefined || longitude === undefined) {
      continue;
    }
    if (
      (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) &&
      Number.isSafeInteger(latitude) &&
      Number.isSafeInteger(longitude)
    ) {
      latitude /= 1_000_000;
      longitude /= 1_000_000;
    }
    if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && (latitude !== 0 || longitude !== 0)) {
      return { latitude, longitude };
    }
  }
}

/** Tag names from `[{ tag }]`, plain strings, or one string. `/` would nest tags in the library, so it becomes a space. */
function parseFlickrTags(value: unknown): string[] {
  const tags = new Set<string>();
  for (const entry of list(value)) {
    const named = record(entry);
    const raw = text(named ? (named.tag ?? named.name) : entry);
    const tag = raw?.replaceAll('/', ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 255);
    if (tag) {
      tags.add(tag);
    }
    if (tags.size >= MAX_TAGS) {
      break;
    }
  }
  return [...tags];
}

/**
 * A `photo_<id>.json`, or undefined for JSON that is not one. The photo id is the JSON's own, or the
 * one in the file name when the JSON has none.
 */
export function parseFlickrPhoto(value: unknown, fileName = ''): FlickrStagedPhoto | undefined {
  const data = record(value);
  const photoId = photoIdOf(data?.id) ?? photoIdOf(fileName.match(/^photo_(\d+)\.json$/iu)?.[1]);
  if (!data || !photoId) {
    return;
  }
  const name = text(data.name) ?? text(data.title);
  const description = text(data.description) ?? name;
  const takenAt = parseFlickrDate(data.date_taken ?? data.datetaken);
  const geo = parseFlickrGeo(data.geo);
  const tags = parseFlickrTags(data.tags);
  const privacy = text(data.privacy)?.toLowerCase();

  const albums = new Set<string>();
  const albumIds = new Set<string>();
  for (const entry of list(data.albums).slice(0, MAX_ALBUMS_PER_PHOTO)) {
    const album = record(entry);
    const title = text(album ? album.title : entry);
    const id = text(album?.id);
    if (title) {
      albums.add(title.slice(0, 255));
    } else if (id) {
      albumIds.add(id);
    }
  }

  return {
    title: (name ?? '').slice(0, 4096),
    ...(description && { description: description.slice(0, 100_000) }),
    ...(takenAt && { takenAt }),
    ...(geo && { latitude: geo.latitude, longitude: geo.longitude }),
    ...(tags.length > 0 && { tags }),
    ...(privacy !== undefined && privacy !== 'public' && { private: true }),
    flickr: { photoId, albums: [...albums], albumIds: [...albumIds] },
  };
}

/** `albums.json`: `{ albums: [{ id, title, photos: [ids] }] }`, or the list itself. Albums without a title are left out. */
export function parseFlickrAlbums(value: unknown): FlickrAlbum[] {
  const albums: FlickrAlbum[] = [];
  for (const entry of list(record(value)?.albums ?? (Array.isArray(value) ? value : []))) {
    const album = record(entry);
    const title = text(album?.title)?.slice(0, 255);
    if (!album || !title) {
      continue;
    }
    const id = text(album.id);
    const photos = list(album.photos).flatMap((photo) => photoIdOf(record(photo)?.id ?? photo) ?? []);
    albums.push({ ...(id && { id }), title, photos });
  }
  return albums;
}

/**
 * What a staged JSON file of a Flickr export holds, by its name and then by its shape; undefined for
 * the export's other JSON (profile, contacts, comments, …), which the import does not read.
 */
export function parseFlickrJson(fileName: string, value: unknown): FlickrStaged | undefined {
  if (/^albums(?:[_-]?part[_-]?\d+)?\.json$/iu.test(fileName)) {
    const albumIndex = parseFlickrAlbums(value);
    return albumIndex.length > 0 ? { title: fileName, flickr: { albumIndex } } : undefined;
  }
  const data = record(value);
  if (/^photo_\d+\.json$/iu.test(fileName) || (data && ('date_taken' in data || 'photopage' in data))) {
    return parseFlickrPhoto(value, fileName);
  }
}

/**
 * The photo ids a media file's name could carry, most likely first. Flickr names an original
 * `<title>_<id>_o.<ext>` (a video may lack the `_o`), and the title can itself hold underscores and
 * numbers, so the number nearest the end is the likeliest and earlier ones are only alternatives.
 */
export function flickrPhotoIdCandidates(fileName: string): string[] {
  const parts = fileName.replace(/\.[^.]*$/u, '').split('_');
  if (parts.length > 1 && /^o$/iu.test(parts.at(-1)!)) {
    parts.pop();
  }
  const ids: string[] = [];
  for (const part of parts.toReversed()) {
    const id = photoIdOf(part);
    if (id && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

/** The photo id a media file's name carries, by Flickr's naming alone. */
export const flickrPhotoId = (fileName: string): string | undefined => flickrPhotoIdCandidates(fileName)[0];

export type FlickrJoinFile = {
  id: string;
  name: string;
  relativePath: string;
  kind: 'image' | 'video' | 'sidecar';
  metadata: TakeoutMetadata | null;
};

export type FlickrJoinedItem = {
  fileId: string;
  name: string;
  /** The photo's JSON, once per distinct content; several only when parts disagree. */
  candidates: TakeoutSidecarCandidate[];
  /** Titles of the albums the photo is in. */
  albums: string[];
};

const stagedOf = (file: FlickrJoinFile) =>
  file.kind === 'sidecar' ? record(record(file.metadata)?.flickr) : undefined;

/**
 * Join every photo and video of an export to its JSON and its albums by photo id, across all parts:
 * `files` is everything staged for the import, in any order. A media file whose name holds several
 * numbers takes the one a `photo_<id>.json` or an album actually names. A file with no JSON is still
 * returned, without candidates, so it is imported and reported as missing its details.
 */
export function joinFlickrExport(files: FlickrJoinFile[]): FlickrJoinedItem[] {
  const photos = new Map<string, Array<{ file: FlickrJoinFile; photo: FlickrStagedPhoto }>>();
  const albumTitles = new Map<string, string>();
  const memberships = new Map<string, Set<string>>();
  for (const file of files) {
    const flickr = stagedOf(file);
    if (!flickr) {
      continue;
    }
    if (typeof flickr.photoId === 'string') {
      const group = photos.get(flickr.photoId);
      const entry = { file, photo: file.metadata as FlickrStagedPhoto };
      if (group) group.push(entry);
      else photos.set(flickr.photoId, [entry]);
    }
    for (const album of Array.isArray(flickr.albumIndex) ? (flickr.albumIndex as FlickrAlbum[]) : []) {
      if (album.id) {
        albumTitles.set(album.id, album.title);
      }
      for (const photoId of album.photos) {
        const titles = memberships.get(photoId);
        if (titles) titles.add(album.title);
        else memberships.set(photoId, new Set([album.title]));
      }
    }
  }

  // The number nearest the end of a media file's name is its own photo id. An earlier number is only an
  // alternative when no media file's name ends in it: otherwise `IMG_1234_5678_o.jpg`, whose own JSON
  // is missing, would take the details, albums and privacy of the photo `…_1234_o.jpg`.
  const media = files.filter((file) => file.kind !== 'sidecar');
  const claimed = new Set(media.flatMap((file) => flickrPhotoIdCandidates(file.name).slice(0, 1)));
  const photoIdFor = (file: FlickrJoinFile) => {
    const [own, ...earlier] = flickrPhotoIdCandidates(file.name);
    if (!own || photos.has(own) || memberships.has(own)) {
      return own;
    }
    const free = earlier.filter((id) => !claimed.has(id));
    return free.find((id) => photos.has(id)) ?? free.find((id) => memberships.has(id)) ?? own;
  };

  const items: FlickrJoinedItem[] = [];
  for (const file of media) {
    const photoId = photoIdFor(file);
    const albums = new Set<string>();
    const candidates = new Map<string, TakeoutSidecarCandidate>();
    for (const { file: sidecar, photo } of (photoId && photos.get(photoId)) || []) {
      const { flickr, ...metadata } = photo;
      for (const title of flickr.albums) {
        albums.add(title);
      }
      for (const id of flickr.albumIds) {
        const title = albumTitles.get(id);
        if (title) {
          albums.add(title);
        }
      }
      const key = JSON.stringify(metadata);
      if (!candidates.has(key)) {
        candidates.set(key, { id: sidecar.id, path: sidecar.relativePath, metadata });
      }
    }
    for (const title of (photoId && memberships.get(photoId)) || []) {
      albums.add(title);
    }
    items.push({ fileId: file.id, name: file.name, candidates: candidates.values().toArray(), albums: [...albums] });
  }
  return items;
}
