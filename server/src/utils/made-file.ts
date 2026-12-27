import { basename } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const PREVIEW = new RegExp(`^${UUID}_`);
const FACE = new RegExp(String.raw`^${UUID}\.jpeg$`);
const PLAYBACK = new RegExp(String.raw`^${UUID}(\.|-studio-hdr-)`);
const MOTION = new RegExp(String.raw`^${UUID}-MP\.mp4$`);

const isIn = (folder: StorageFolder, path: string) => isPathWithin(StorageCore.getBaseFolder(folder), path);

/**
 * What Frameleaf made itself, read from where a file is and what it is called: a preview or playback copy
 * named after its photo, or a person's face picture, named after the person. Anything else is `null`, and
 * may be the only copy of something.
 */
export const madeFile = (path: string): { kind: 'photo'; id: string } | { kind: 'face' } | null => {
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

/** The video half of a motion photo: an original, kept beside the playback copies. Its id is not a photo's. */
export const isMotionVideo = (path: string): boolean =>
  isIn(StorageFolder.EncodedVideo, path) && MOTION.test(basename(path));
