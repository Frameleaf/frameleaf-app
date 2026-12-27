import { basename, relative, sep } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const PREVIEW = new RegExp(`^${UUID}_`);
const FACE = new RegExp(String.raw`^${UUID}\.jpeg$`);
const PLAYBACK = new RegExp(String.raw`^${UUID}(\.|-studio-hdr-)`);
const ID = new RegExp(`^${UUID}$`);
/** Where cloud jobs (`cloud_ml_<id>`, `cloud_ml_input_<key>`) and restorations (`restorationWorkDir`) work. */
const WORK_FOLDER = new RegExp(`^(cloud_ml_.+|restore_${UUID}_work)$`);

const isIn = (folder: StorageFolder, path: string) => isPathWithin(StorageCore.getBaseFolder(folder), path);

/** The folders between a managed folder and the file, outermost first. */
const foldersIn = (folder: StorageFolder, path: string) =>
  relative(StorageCore.getBaseFolder(folder), path).split(sep).slice(0, -1);

/** A file Frameleaf is working on, or streams from. It may come from a Locked photo, and is never a finished copy. */
const isWorkFile = (path: string): boolean => {
  if (isIn(StorageFolder.Thumbnails, path)) {
    return foldersIn(StorageFolder.Thumbnails, path).some((name) => WORK_FOLDER.test(name));
  }
  if (!isIn(StorageFolder.EncodedVideo, path)) {
    return false;
  }
  const folders = foldersIn(StorageFolder.EncodedVideo, path);
  const [ownerId, sessionId] = [folders[0], folders[3]];
  return ID.test(sessionId) && isPathWithin(StorageCore.getHlsSessionFolder({ ownerId, sessionId }), path);
};

/**
 * What Frameleaf made itself, read from where a file is and what it is called: a preview or playback copy
 * named after its photo, or a person's face picture, named after the person. Anything else is `null`, and
 * may be the only copy of something.
 */
export const madeFile = (path: string): { kind: 'photo'; id: string } | { kind: 'face' } | null => {
  if (isWorkFile(path)) {
    return null;
  }
  const name = basename(path);
  if (isIn(StorageFolder.Thumbnails, path)) {
    const id = PREVIEW.exec(name)?.[1];
    if (id) {
      return { kind: 'photo', id };
    }
    return FACE.test(name) ? { kind: 'face' } : null;
  }
  const id = isIn(StorageFolder.EncodedVideo, path) ? PLAYBACK.exec(name)?.[1] : undefined;
  return id ? { kind: 'photo', id } : null;
};

/** Whether a file is kept with the previews or the playback copies, where a found file is matched but never added. */
export const isAmongCopies = (path: string): boolean =>
  isIn(StorageFolder.Thumbnails, path) || isIn(StorageFolder.EncodedVideo, path);

/**
 * Whether a file among the copies may be somebody's original: one put there, or the video half of a motion photo
 * (`<id>-MP.mp4`), which is kept there. A creator's pictures and the covers of imported videos are not: an import
 * removes and replaces them by name (`MediaImportService`), so a photo's original must never be one of them.
 */
export const mayBeOriginalAmongCopies = (path: string): boolean =>
  isAmongCopies(path) &&
  madeFile(path) === null &&
  !isWorkFile(path) &&
  !(isIn(StorageFolder.Thumbnails, path) && foldersIn(StorageFolder.Thumbnails, path)[1] === 'media-creators');
