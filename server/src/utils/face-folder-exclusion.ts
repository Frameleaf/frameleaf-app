import { sql } from 'kysely';
import { posix } from 'node:path';
import { displayPathSql } from 'src/utils/library-path.js';

/** Longest folder path an exclusion accepts. */
export const FACE_FOLDER_EXCLUSION_MAX_LENGTH = 4096;

/**
 * Longest stored folder, in UTF-8 bytes: the unique (owner, folder) index holds it whole, and an index entry
 * must fit about a third of a page (2704 bytes) even when it does not compress.
 */
export const FACE_FOLDER_EXCLUSION_MAX_BYTES = 2048;

/**
 * FL-934: the stored form of a folder left out of face recognition: an absolute path, `.` and `..` resolved,
 * repeated slashes folded, ending in exactly one `/` so `/photos/scan/` never matches `/photos/scans/...`.
 * Spaces are part of a folder's name and are kept. Null when it is not an absolute folder path, names the
 * root (which would leave out every photo), or is too long to store.
 */
export const normaliseFaceFolderPrefix = (input: string): string | null => {
  if (!input.startsWith('/') || input.includes('\0') || input.length > FACE_FOLDER_EXCLUSION_MAX_LENGTH) {
    return null;
  }
  const folder = posix.normalize(input).replace(/\/+$/, '');
  const prefix = `${folder}/`;
  return folder === '' || Buffer.byteLength(prefix) > FACE_FOLDER_EXCLUSION_MAX_BYTES ? null : prefix;
};

/**
 * FL-934: true when the photo under `alias` is in the folder `pathPrefix` or one inside it. The folder is the
 * one the Folders page shows the photo in (`displayPathSql`: its library path, else its original's path).
 */
export const inFaceFolder = (pathPrefix: string, alias = 'asset') =>
  sql<boolean>`starts_with(${displayPathSql(alias)}, ${pathPrefix})`;

/**
 * FL-934: true when the photo under `alias` is in a folder its own owner left out of face recognition. Matched
 * against the photo's owner, so a partner's copy follows the exclusions of whoever owns the copy.
 */
export const faceFolderExcluded = (alias = 'asset') => sql<boolean>`exists (
  select 1 from face_folder_exclusion
  where face_folder_exclusion."ownerId" = ${sql.ref(`${alias}.ownerId`)}
    and starts_with(${displayPathSql(alias)}, face_folder_exclusion."pathPrefix")
)`;
