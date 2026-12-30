import { basename, relative, sep } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/**
 * The whole name of each picture Frameleaf makes, after the id of its photo. One that is left out here is never
 * cleared, so a name goes in only when nothing a person sent or made can have it.
 */
const PICTURES = [
  // `StorageCore.getImagePath`, and the pictures of a version of a video (`generateVideoThumbnails`)
  String.raw`(fullsize|preview|hdr_preview|hdr_fullsize|thumbnail)(_edited)?\.(jpeg|webp|jxl|tiff)`,
  String.raw`(preview|thumbnail)_edited_${UUID}_${UUID}\.(jpeg|webp)`,
  // a video's cover, named after what it was made from (`renditionIdentity` in `generateVideoThumbnails`)
  String.raw`(preview|thumbnail)_[0-9a-f]{64}\.(jpeg|webp)`,
  // frames of a video: `cutAndPublish`, `getLegacyVideoDuplicateFramePaths`, `ImageEnrichmentService`
  String.raw`moment_[0-9a-z]+_\d+\.jpeg`,
  String.raw`video_duplicate_[0-7]\.jpeg`,
  String.raw`description_grid\.jpeg`,
  // developed versions (`AssetDevelopService.getOutputPaths`; older ones have one id) and generated pictures
  String.raw`develop_${UUID}(_${UUID})?_((master|preview|thumbnail)\.(jpeg|webp)|(master|preview)_hdr\.jpg)`,
  String.raw`develop_generative_${UUID}\.png`,
  // `restorationOutputPaths`
  String.raw`restore_${UUID}_((before|after|result)\.(jpg|png|webp|mp4)|result_preview\.jpg)`,
];
/** A picture that is still being written, or was cut short, has an ending of its own after its name. */
const PREVIEW = new RegExp(String.raw`^(${UUID})_(${PICTURES.join('|')})(\.tmp|\.${UUID}\.(tmp|part))?$`);
/** Files a person sent for a version of a photo, kept beside its previews (`AssetDevelopService`). */
const SENT = new RegExp(String.raw`^${UUID}_develop_(import_${UUID}\.[a-z]+|artifact_[0-9a-f]{64}\.png)$`);
const FACE = new RegExp(String.raw`^${UUID}\.jpeg$`);
/** `StorageCore.getEncodedVideoPath`, `getStudioHdrProxyPath`, and edited videos (`getEditedEncodedVideoPath`, `renderVideoVersionFrom`). */
const PLAYBACK = new RegExp(
  String.raw`^(${UUID})(-studio-hdr-${UUID}|_edited(\.${UUID}_${UUID}\.(master|proxy))?)?\.mp4$`,
);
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
 * removes and replaces them by name (`MediaImportService`), so a photo's original must never be one of them. Nor
 * is a file sent for a version of a photo, which goes with that version.
 */
export const mayBeOriginalAmongCopies = (path: string): boolean =>
  isAmongCopies(path) &&
  madeFile(path) === null &&
  !isWorkFile(path) &&
  !SENT.test(basename(path)) &&
  !(isIn(StorageFolder.Thumbnails, path) && foldersIn(StorageFolder.Thumbnails, path)[1] === 'media-creators');
