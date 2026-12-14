import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { VideoInterfaces } from 'src/types.js';
import { StorageAsset } from 'src/database.js';
import {
  AssetFileType,
  AssetPathType,
  ImageFormat,
  PathType,
  PersonPathType,
  RawExtractedFormat,
  StorageFolder,
} from 'src/enum.js';
import {
  ASSET_MOVE_PATH_TYPES,
  AssetMovePathType,
  AssetRepository,
  getStagedMovePath,
} from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MoveRepository } from 'src/repositories/move.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { getAssetFile } from 'src/utils/asset.util.js';

/**
 * FL-2140: the one file a sidecar's move may replace: the asset's own former sidecar. Both run while the move
 * holds the locks of its paths, and neither throws.
 */
export interface DisplacedFile {
  /** Checks that the file at the new path is the former sidecar and copies it aside; false keeps it there. */
  backUp: () => Promise<boolean>;
  /** The move did not go through: the former sidecar is at the new path again, and its copy is gone. */
  restore: () => Promise<void>;
}

export interface MoveRequest {
  entityId: string;
  /** a person is owned, so the owner is needed to save the new path */
  ownerId?: string;
  pathType: PathType;
  oldPath: string | null;
  newPath: string;
  assetInfo?: {
    sizeInBytes: number;
    checksum: Buffer;
  };
  displaces?: DisplacedFile;
}

export type ThumbnailPathEntity = { id: string; ownerId: string };

export type PersonThumbnailPathEntity = { personGroupId: string; ownerId: string };

export type HlsSessionFolder = { ownerId: string; sessionId: string };

export type HlsVariantFolder = { ownerId: string; sessionId: string; variantIndex: number };

export type ImagePathOptions = { fileType: AssetFileType; format: ImageFormat | RawExtractedFormat; isEdited: boolean };

let instance: StorageCore | null;

/**
 * FL-1333: the files a move never puts onto another file, which could be someone's photo: an original and its
 * sidecar. Every other file (a thumbnail, preview, full-size image, encoded video or face) can be made again,
 * so a leftover at its new path is replaced rather than left to block the move for good.
 */
const NEVER_REPLACED_PATH_TYPES: ReadonlySet<PathType> = new Set<PathType>([
  AssetPathType.Original,
  AssetFileType.Sidecar,
]);

/**
 * FL-1333: the errors from removing a name that certainly left it in place (refused before anything changed).
 * Any other error, such as a network share's EIO or ETIMEDOUT, may come after the server removed the name.
 */
const UNLINK_LEFT_THE_NAME: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);

let mediaLocation: string | undefined;

export class StorageCore {
  /**
   * FL-179: recorded moves already reported as kept (mismatched, or FL-1333 a new path another record names), so a
   * nightly retry does not warn again. Keyed by the reason and the move.
   */
  private reportedMoves = new Set<string>();

  /** Folders moves made whose entry in their parent is not flushed to disk yet. */
  private unflushedFolders = new Set<string>();

  private constructor(
    private assetRepository: AssetRepository,
    private configRepository: ConfigRepository,
    private cryptoRepository: CryptoRepository,
    private moveRepository: MoveRepository,
    private personRepository: PersonRepository,
    private storageRepository: StorageRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(StorageCore.name);
  }

  static create(
    assetRepository: AssetRepository,
    configRepository: ConfigRepository,
    cryptoRepository: CryptoRepository,
    moveRepository: MoveRepository,
    personRepository: PersonRepository,
    storageRepository: StorageRepository,
    systemMetadataRepository: SystemMetadataRepository,
    logger: LoggingRepository,
  ) {
    if (!instance) {
      instance = new StorageCore(
        assetRepository,
        configRepository,
        cryptoRepository,
        moveRepository,
        personRepository,
        storageRepository,
        systemMetadataRepository,
        logger,
      );
    }

    return instance;
  }

  static reset() {
    instance = null;
  }

  static getMediaLocation(): string {
    if (mediaLocation === undefined) {
      throw new Error('Media location is not set.');
    }

    return mediaLocation;
  }

  /** Universal storage file trash: `<media>/file-trash/<folderId>/<file name>`, one folder per entry. */
  static getFileTrashPath(folderId: string, originalFileName: string) {
    const name = originalFileName.replaceAll('/', '_').replaceAll('\0', '') || 'original';
    return join(
      StorageCore.getMediaLocation(),
      'file-trash',
      folderId,
      name === '.' || name === '..' ? 'original' : name,
    );
  }

  /**
   * FL-1477: every server's own folder for exports copied in to import (`<media>/imports`). It sits
   * beside the library and is never crawled into it; Google Photos and Eagle imports may always read it.
   */
  static getImportsFolder() {
    return join(StorageCore.getMediaLocation(), 'imports');
  }

  /**
   * The folders administrators may import from: the built-in Imports folder (id `imports`), then
   * `FRAMELEAF_IMPORT_ROOTS` numbered by position, so ids stored with earlier imports stay the same.
   */
  static getImportRoots(configured: readonly string[]) {
    return [
      { id: 'imports', path: StorageCore.getImportsFolder(), builtIn: true },
      ...configured.map((root, index) => ({ id: String(index), path: root, builtIn: false })),
    ];
  }

  static setMediaLocation(location: string) {
    mediaLocation = location;
  }

  static getFolderLocation(folder: StorageFolder, userId: string) {
    return join(StorageCore.getBaseFolder(folder), userId);
  }

  static getLibraryFolder(user: { storageLabel: string | null; id: string }) {
    return join(StorageCore.getBaseFolder(StorageFolder.Library), user.storageLabel || user.id);
  }

  static getBaseFolder(folder: StorageFolder) {
    return join(StorageCore.getMediaLocation(), folder);
  }

  static getPersonThumbnailPath(person: PersonThumbnailPathEntity) {
    return StorageCore.getNestedPath(StorageFolder.Thumbnails, person.ownerId, `${person.personGroupId}.jpeg`);
  }

  static getImagePath(asset: ThumbnailPathEntity, { fileType, format, isEdited }: ImagePathOptions) {
    return StorageCore.getNestedPath(
      StorageFolder.Thumbnails,
      asset.ownerId,
      `${asset.id}_${fileType}${isEdited ? '_edited' : ''}.${format}`,
    );
  }

  static getEncodedVideoPath(asset: ThumbnailPathEntity) {
    return StorageCore.getNestedPath(StorageFolder.EncodedVideo, asset.ownerId, `${asset.id}.mp4`);
  }

  /** FL-97: the Studio HDR intermediate, beside the playback transcode. */
  /**
   * FL-97: one Studio HDR intermediate generation. Every generation gets its own name, so no
   * encode ever overwrites a file a row still names or a queued FileDelete will remove.
   */
  static getStudioHdrProxyPath(asset: ThumbnailPathEntity, generation: string) {
    return StorageCore.getNestedPath(
      StorageFolder.EncodedVideo,
      asset.ownerId,
      `${asset.id}-studio-hdr-${generation}.mp4`,
    );
  }

  static getHlsSessionFolder({ ownerId, sessionId }: HlsSessionFolder) {
    return StorageCore.getNestedPath(StorageFolder.EncodedVideo, ownerId, sessionId);
  }

  static getHlsVariantFolder({ ownerId, sessionId, variantIndex }: HlsVariantFolder) {
    return join(StorageCore.getHlsSessionFolder({ ownerId, sessionId }), variantIndex.toString());
  }

  static getAndroidMotionPath(asset: ThumbnailPathEntity, uuid: string) {
    return StorageCore.getNestedPath(StorageFolder.EncodedVideo, asset.ownerId, `${uuid}-MP.mp4`);
  }

  static isAndroidMotionPath(originalPath: string) {
    return originalPath.startsWith(StorageCore.getBaseFolder(StorageFolder.EncodedVideo) + '/');
  }

  static isImmichPath(path: string) {
    const resolvedPath = resolve(path);
    const resolvedAppMediaLocation = StorageCore.getMediaLocation();
    const normalizedPath = resolvedPath.endsWith('/') ? resolvedPath : resolvedPath + '/';
    const normalizedAppMediaLocation = resolvedAppMediaLocation.endsWith('/')
      ? resolvedAppMediaLocation
      : resolvedAppMediaLocation + '/';
    return normalizedPath.startsWith(normalizedAppMediaLocation);
  }

  async moveAssetImage(asset: StorageAsset, fileType: AssetFileType, format: ImageFormat) {
    const { id: entityId, files } = asset;
    const oldFile = getAssetFile(files, fileType, { isEdited: false });
    return this.moveFile({
      entityId,
      pathType: fileType,
      oldPath: oldFile?.path || null,
      newPath: StorageCore.getImagePath(asset, { fileType, format, isEdited: false }),
    });
  }

  async moveAssetVideo(asset: StorageAsset) {
    const encodedVideoFile = getAssetFile(asset.files, AssetFileType.EncodedVideo, { isEdited: false });
    return this.moveFile({
      entityId: asset.id,
      pathType: AssetPathType.EncodedVideo,
      oldPath: encodedVideoFile?.path || null,
      newPath: StorageCore.getEncodedVideoPath(asset),
    });
  }

  async movePersonFile(person: PersonThumbnailPathEntity & { thumbnailPath: string }, pathType: PersonPathType) {
    const { ownerId, personGroupId, thumbnailPath } = person;
    switch (pathType) {
      case PersonPathType.Face: {
        await this.moveFile({
          entityId: personGroupId,
          ownerId,
          pathType,
          oldPath: thumbnailPath,
          newPath: StorageCore.getPersonThumbnailPath(person),
        });
      }
    }
  }

  /** Whether the file is at `newPath` and recorded there when this returns. */
  async moveFile(request: MoveRequest): Promise<boolean> {
    const { entityId, ownerId, pathType, oldPath, newPath, assetInfo, displaces } = request;
    if (!oldPath) {
      return false;
    }
    if (oldPath === newPath) {
      return true;
    }

    this.ensureMoveFolders(newPath);

    let move = await this.moveRepository.getByEntity(entityId, pathType);
    if (move) {
      // an attempt that stopped, perhaps in another process, may have made folders and not flushed them
      this.markUnflushed(resolve(dirname(newPath)), StorageCore.getMediaLocation());
      this.logger.log(`Attempting to finish incomplete move: ${move.oldPath} => ${move.newPath}`);
      const isOldPathExists = await this.storageRepository.checkFileExists(move.oldPath);
      const isNewPathExists = await this.storageRepository.checkFileExists(move.newPath);
      const newPathCheck = isNewPathExists ? move.newPath : null;
      const actualPath = isOldPathExists ? move.oldPath : newPathCheck;
      if (!actualPath) {
        this.logger.warn('Unable to complete move. File does not exist at either location.');
        return false;
      }

      const isFileAtNewLocation = actualPath === move.newPath;
      this.logger.log(`Found file at ${isFileAtNewLocation ? 'new' : 'old'} location`);

      if (
        isFileAtNewLocation &&
        !(await this.verifyNewPathContentsMatchesExpected(move.oldPath, move.newPath, assetInfo))
      ) {
        this.logger.fatal(
          `Skipping move as file verification failed, old file is missing and new file is different to what was expected`,
        );
        return false;
      }

      // FL-179: a copy an interrupted attempt staged for the recorded new path is not needed any more
      if (move.newPath !== newPath) {
        await this.clearStaged(getStagedMovePath(move.newPath, move.id));
      }
      move = await this.moveRepository.update(move.id, { id: move.id, oldPath: actualPath, newPath });
    } else {
      move = await this.moveRepository.create({ entityId, pathType, oldPath, newPath });
    }

    if (pathType === AssetPathType.Original && !assetInfo) {
      this.logger.warn(`Unable to complete move. Missing asset info for ${entityId}`);
      return false;
    }

    const source = move.oldPath;
    const replace = !NEVER_REPLACED_PATH_TYPES.has(pathType);

    if (!ASSET_MOVE_PATH_TYPES.has(pathType)) {
      if (source !== newPath && !(await this.moveAcrossFilesystems(source, newPath, move.id, replace, assetInfo))) {
        return false;
      }
      await this.savePath(pathType, entityId, newPath, ownerId);
      await this.moveRepository.delete(move.id);
      return true;
    }

    // FL-179: an asset's file is moved and its new path saved as one unit, under the path locks and the
    // asset's row lock, so the move cannot race the asset's removal. Only a rename runs in that unit; a
    // move across filesystems is copied and verified first, beside the new path, and then renamed. The
    // move stays recorded until the new path is saved, so one interrupted in between is finished next time.
    const moveArgs = {
      moveId: move.id,
      assetId: entityId,
      pathType: pathType as AssetMovePathType,
      from: oldPath,
      source,
      to: newPath,
    };
    // what the filesystem side did, set from inside the move's transaction
    const state = { crossDevice: false, placed: false };
    let result = await this.assetRepository.moveFile(moveArgs, {
      rename: async () => {
        if (source === newPath) {
          return true;
        }
        const renamed = await this.renameOrDisplace(source, newPath, replace, displaces);
        state.crossDevice = renamed === 'cross-device';
        return renamed === 'renamed';
      },
      undo: async () => {
        if (source !== newPath) {
          await this.undoRename(newPath, source, replace);
          await displaces?.restore();
        }
      },
      finish: () => Promise.resolve(),
    });

    if (result === 'failed' && state.crossDevice) {
      const staged = await this.stageCopy(source, getStagedMovePath(newPath, move.id), assetInfo);
      if (!staged) {
        return false;
      }
      try {
        result = await this.assetRepository.moveFile(moveArgs, {
          rename: async () => {
            state.placed = await this.placeStaged(staged, newPath, replace, displaces);
            return state.placed;
          },
          // the source is untouched until the new path is saved
          undo: async () => {
            state.placed = false;
            await this.undoRename(newPath, staged, replace);
            await displaces?.restore();
          },
          finish: () => this.removeSource(source),
        });
      } finally {
        if (!state.placed) {
          await this.removeStaged(staged);
        }
      }
    }

    switch (result) {
      case 'removed': {
        this.logger.log(`Skipped moving ${oldPath}: asset ${entityId} was removed`);
        break;
      }
      case 'changed': {
        this.logger.log(`Skipped moving ${oldPath}: asset ${entityId} no longer uses it`);
        break;
      }
      case 'deferred': {
        this.logger.log(`Deferred moving ${oldPath}: records that cannot change now name it; the nightly job retries`);
        break;
      }
      case 'mismatched': {
        this.reportKeptMove(
          `mismatched:${move.id}`,
          `Deferred moving ${oldPath}: asset ${entityId} is mapped to another file; the move is kept until they agree`,
        );
        break;
      }
      case 'taken': {
        // FL-1333: the file was found at a name another record holds (a recorded move whose old path is gone), or the
        // new path was taken since the template chose it. Read again only to say which.
        if (source !== oldPath && (await this.assetRepository.isPathNamedByOthers(entityId, source))) {
          this.reportKeptMove(
            `taken-source:${move.id}`,
            `Deferred moving ${oldPath}: its file was found at ${source}, but another record names ${source}; nothing is moved from there and the move is kept`,
          );
        } else {
          this.reportKeptMove(
            `taken:${move.id}`,
            `Deferred moving ${oldPath} to ${newPath}: another record names ${newPath}; the move is kept and the next run picks another name`,
          );
        }
        break;
      }
      case 'moved':
      case 'failed': {
        break;
      }
    }
    return result === 'moved';
  }

  /** A kept move is retried every night: it is reported once per recorded move and reason, then only in debug. */
  private reportKeptMove(key: string, message: string) {
    if (this.reportedMoves.has(key)) {
      this.logger.debug(message);
    } else {
      this.reportedMoves.add(key);
      this.logger.warn(message);
    }
  }

  /**
   * Moves a file within one filesystem without replacing a file at `to` (FL-1333): the file is linked at `to`,
   * which fails when anything is there, and only then is its old name removed. When `to` is this file already
   * (an interrupted move linked it there and stopped), the move is finished. Any other file there is kept
   * (`exists`) unless `replace`, for a file that can be made again. `exists` changed nothing; `failed` left the
   * file at `from`, or under both names when removing `from` failed unclearly, for the recorded move to finish. A
   * move to another filesystem is reported rather than attempted.
   */
  private async rename(
    from: string,
    to: string,
    replace = false,
  ): Promise<'renamed' | 'cross-device' | 'exists' | 'failed'> {
    this.logger.debug(`Attempting to rename file: ${from} => ${to}`);
    try {
      await this.storageRepository.link(from, to);
    } catch (error: any) {
      switch (error?.code) {
        case 'EEXIST': {
          return this.renameOntoExisting(from, to, replace);
        }
        case 'EXDEV': {
          return 'cross-device';
        }
        case 'EPERM':
        case 'ENOTSUP':
        case 'EOPNOTSUPP':
        case 'ENOSYS': {
          return this.renameWithoutLink(from, to, replace);
        }
        default: {
          this.logger.warn(
            `Unable to complete move. Error linking file with code ${error?.code} and message: ${error?.message}`,
          );
          return 'failed';
        }
      }
    }
    try {
      await this.storageRepository.unlink(from);
      return 'renamed';
    } catch (error: any) {
      this.logger.warn(`Unable to complete move. Error removing ${from} once linked at ${to}: ${error}`);
      return this.afterFailedUnlink(from, to, error, true);
    }
  }

  /** `rename`, which may also replace the file `displaces` vouches for, once that file has a copy (FL-2140). */
  private async renameOrDisplace(from: string, to: string, replace: boolean, displaces?: DisplacedFile) {
    const result = await this.rename(from, to, replace);
    if (result !== 'exists' || !displaces || !(await displaces.backUp())) {
      return result;
    }
    const replaced = await this.rename(from, to, true);
    if (replaced !== 'renamed') {
      await displaces.restore();
    }
    return replaced;
  }

  /**
   * Removing `from`, once the file was linked at `to`, failed. An unclear failure (a network drive that timed
   * out after removing the name) may have removed it anyway, leaving `to` the file's only name, and the check
   * that follows may be answered from the share's cache, so nothing is taken back on trust:
   * - `from` is gone: the move is made (`renamed`).
   * - `from` still names the file, and the error certainly left it (`takeBack` and an error such as EACCES):
   *   the link at `to` is removed (`failed`, as if nothing was tried).
   * - anything else, or it cannot tell: both names stay (`failed`), and the next run finishes the move.
   */
  private async afterFailedUnlink(
    from: string,
    to: string,
    error: unknown,
    takeBack: boolean,
  ): Promise<'renamed' | 'failed'> {
    let stillLinked = false;
    try {
      stillLinked = await this.storageRepository.isOtherLinkOf(from, to);
    } catch (checkError: any) {
      if (checkError?.code === 'ENOENT' && checkError?.path === from) {
        this.logger.log(`Removed ${from} despite the error (${error}): the file is at ${to}`);
        return 'renamed';
      }
      this.logger.warn(`Unable to tell whether ${from} still names the file at ${to}: ${checkError}`);
    }
    if (!stillLinked) {
      this.logger.warn(`Keeping ${from} and ${to}: ${from} is not known to name the file still`);
      return 'failed';
    }
    if (!takeBack) {
      return 'failed';
    }
    if (!UNLINK_LEFT_THE_NAME.has((error as { code?: string } | undefined)?.code ?? '')) {
      this.logger.warn(`Keeping ${from} and ${to}: removing ${from} may have gone through despite the error`);
      return 'failed';
    }
    // the file was never anywhere but `from`: the new link is taken back
    try {
      await this.storageRepository.unlink(to);
    } catch (unlinkError: any) {
      this.logger.error(
        `Unable to remove ${to}, a second name of ${from}; the recorded move keeps both: ${unlinkError}`,
      );
    }
    return 'failed';
  }

  /** A file is at `to` already: this file under a second name, or another file. */
  private async renameOntoExisting(
    from: string,
    to: string,
    replace: boolean,
  ): Promise<'renamed' | 'cross-device' | 'exists' | 'failed'> {
    if (await this.isOtherLinkOf(from, to)) {
      this.logger.log(`Finishing an interrupted move: ${from} is linked at ${to} already`);
      try {
        await this.storageRepository.unlink(from);
        return 'renamed';
      } catch (error: any) {
        // both names stay, as the interrupted move left them, for the next run
        this.logger.warn(`Unable to complete move. Error removing ${from}, linked at ${to} already: ${error}`);
        return this.afterFailedUnlink(from, to, error, false);
      }
    }
    if (replace) {
      this.logger.log(`Replacing ${to}, a leftover file that can be made again or has a copy`);
      return this.renameInPlace(from, to);
    }
    this.logger.warn(`Unable to move ${from} to ${to}: another file is already there and is never replaced`);
    return 'exists';
  }

  private async renameWithoutLink(
    from: string,
    to: string,
    replace: boolean,
  ): Promise<'renamed' | 'cross-device' | 'exists' | 'failed'> {
    // ponytail: no hard links on this drive; asset moves hold the path lock (lockFilePath), but an outside writer can still race the check
    if (!replace && (await this.storageRepository.checkFileExists(to))) {
      this.logger.warn(`Unable to move ${from} to ${to}: another file is already there and is never replaced`);
      return 'exists';
    }
    return this.renameInPlace(from, to);
  }

  /** `fs.rename`, which replaces a file at `to`. */
  private async renameInPlace(from: string, to: string): Promise<'renamed' | 'cross-device' | 'failed'> {
    try {
      await this.storageRepository.rename(from, to);
      return 'renamed';
    } catch (error: any) {
      if (error?.code === 'EXDEV') {
        return 'cross-device';
      }
      this.logger.warn(
        `Unable to complete move. Error renaming file with code ${error?.code} and message: ${error?.message}`,
      );
      return 'failed';
    }
  }

  /** Whether `second` is another name of the file at `first`; when that cannot be told, it is not. */
  private async isOtherLinkOf(first: string, second: string): Promise<boolean> {
    try {
      return await this.storageRepository.isOtherLinkOf(first, second);
    } catch (error: any) {
      this.logger.warn(`Unable to compare ${first} with ${second}: ${error}`);
      return false;
    }
  }

  /**
   * Puts a moved file back where the rows still name it, as `rename` would move it (an original or sidecar
   * never onto another file there). Never throws: a file it cannot put back stays where it is, and the
   * recorded move resolves it on the next run.
   */
  private async undoRename(from: string, to: string, replace: boolean) {
    const result = await this.rename(from, to, replace);
    if (result !== 'renamed') {
      this.logger.warn(`Unable to move ${from} back to ${to} (${result}); the recorded move finishes it`);
    }
  }

  /**
   * Copies a file to `staged`, beside its new path (so the final step is a rename on one filesystem),
   * verifies the copy and flushes it to disk. A copy an interrupted attempt left there is removed first, and the copy is only
   * ever made where nothing is. Returns the staged path, or nothing when the copy failed or did not match,
   * having removed it.
   */
  private async stageCopy(
    source: string,
    staged: string,
    assetInfo?: { sizeInBytes: number; checksum: Buffer },
  ): Promise<string | undefined> {
    this.logger.debug(`Unable to rename file. Falling back to copy, verify and delete`);
    await this.clearStaged(staged);
    try {
      await this.storageRepository.copyFile(source, staged, constants.COPYFILE_EXCL);
      if (!(await this.verifyNewPathContentsMatchesExpected(source, staged, assetInfo))) {
        this.logger.warn(`Skipping move: the copy does not match ${source}`);
        await this.removeStaged(staged);
        return;
      }
      const { atime, mtime } = await this.storageRepository.stat(source);
      await this.storageRepository.utimes(staged, atime, mtime);
      // the source is removed later, so by then the copy is on disk and not only in memory
      await this.storageRepository.syncFile(staged);
      return staged;
    } catch (error: any) {
      this.logger.warn(`Unable to copy ${source} for its move: ${error}`);
      await this.removeStaged(staged);
    }
  }

  /**
   * Renames a staged copy to its new path and flushes the new directory entries. When they cannot be flushed the
   * copy is taken back, so the source is only ever removed once its copy would survive a power cut.
   */
  private async placeStaged(staged: string, to: string, replace: boolean, displaces?: DisplacedFile): Promise<boolean> {
    if ((await this.renameOrDisplace(staged, to, replace, displaces)) !== 'renamed') {
      return false;
    }
    try {
      await this.storageRepository.syncDirectory(dirname(to));
      await this.flushFolders(to);
      return true;
    } catch (error: any) {
      this.logger.warn(`Unable to complete move. Error flushing ${dirname(to)} to disk: ${error}`);
      await this.undoRename(to, staged, replace);
      await displaces?.restore();
      return false;
    }
  }

  private async removeStaged(staged: string) {
    try {
      await this.storageRepository.unlink(staged);
    } catch (error: any) {
      this.logger.warn(`Unable to remove the temporary copy ${staged}: ${error}`);
    }
  }

  /** Removes a temporary copy an interrupted attempt may have left; that there is none is not reported. */
  private async clearStaged(staged: string) {
    try {
      await this.storageRepository.unlinkIfExists(staged);
    } catch (error: any) {
      this.logger.warn(`Unable to remove the temporary copy ${staged}: ${error}`);
    }
  }

  private async removeSource(source: string) {
    try {
      await this.storageRepository.unlink(source);
    } catch (error: any) {
      this.logger.warn(`Unable to delete old file, it will now no longer be tracked by Frameleaf: ${error.message}`);
    }
  }

  /**
   * A move that is not an asset's (a person's thumbnail): rename, or copy, verify and delete. The move and the
   * placing of its copy replace a file at `to` only when `replace`.
   */
  private async moveAcrossFilesystems(
    source: string,
    to: string,
    moveId: string,
    replace: boolean,
    assetInfo?: { sizeInBytes: number; checksum: Buffer },
  ): Promise<boolean> {
    const renamed = await this.rename(source, to, replace);
    if (renamed !== 'cross-device') {
      return renamed === 'renamed';
    }
    const staged = await this.stageCopy(source, getStagedMovePath(to, moveId), assetInfo);
    if (!staged) {
      return false;
    }
    if (!(await this.placeStaged(staged, to, replace))) {
      await this.removeStaged(staged);
      return false;
    }
    await this.removeSource(source);
    return true;
  }

  /**
   * Whether `newPath` holds the file: its size, then its bytes (FL-1333: always, whatever
   * `storageTemplate.hashVerificationEnabled` says). An asset's file is compared with its recorded checksum;
   * one without (a sidecar, preview or face) with the file at `oldPath`.
   */
  private async verifyNewPathContentsMatchesExpected(
    oldPath: string,
    newPath: string,
    assetInfo?: { sizeInBytes: number; checksum: Buffer },
  ) {
    const newStat = await this.storageRepository.stat(newPath);
    const oldPathSize = assetInfo ? assetInfo.sizeInBytes : (await this.storageRepository.stat(oldPath)).size;
    const newPathSize = newStat.size;
    this.logger.debug(`File size check: ${newPathSize} === ${oldPathSize}`);
    if (newPathSize !== oldPathSize) {
      this.logger.warn(`Unable to complete move. File size mismatch: ${newPathSize} !== ${oldPathSize}`);
      return false;
    }
    let expected: Buffer;
    let actual: Buffer;
    if (assetInfo) {
      expected = assetInfo.checksum;
      // Match algorithm to the stored checksum length (SHA-1 = 20 bytes legacy,
      // SHA-256 = 32 bytes new). Re-uploads in either era should verify cleanly.
      actual = await this.cryptoRepository.hashFileMatching(newPath, expected);
    } else {
      expected = await this.cryptoRepository.hashFile(oldPath, 'sha256');
      actual = await this.cryptoRepository.hashFile(newPath, 'sha256');
    }
    if (!actual.equals(expected)) {
      this.logger.warn(
        `Unable to complete move. File checksum mismatch: ${actual.toString('base64')} !== ${expected.toString('base64')}`,
      );
      return false;
    }
    this.logger.debug(`File checksum check: ${actual.toString('base64')} === ${expected.toString('base64')}`);
    return true;
  }

  ensureFolders(input: string) {
    this.storageRepository.mkdirSync(dirname(input));
  }

  /** `ensureFolders` for a move, remembering the folders it made until `flushFolders` flushes them. */
  private ensureMoveFolders(newPath: string) {
    const folder = resolve(dirname(newPath));
    try {
      const first = this.storageRepository.mkdirSync(folder);
      if (first) {
        this.markUnflushed(folder, dirname(resolve(first)));
      }
    } catch (error) {
      // some of them may have been made
      this.markUnflushed(folder, StorageCore.getMediaLocation());
      throw error;
    }
  }

  private markUnflushed(folder: string, existing: string) {
    for (let current = folder; current !== existing && current !== dirname(current); current = dirname(current)) {
      this.unflushedFolders.add(current);
    }
  }

  /** Flushes the parent of every folder above `file` that is not flushed yet, whichever move made it. */
  private async flushFolders(file: string) {
    for (let folder = resolve(dirname(file)); folder !== dirname(folder); folder = dirname(folder)) {
      if (this.unflushedFolders.has(folder)) {
        await this.storageRepository.syncDirectory(dirname(folder));
        this.unflushedFolders.delete(folder);
      }
    }
  }

  removeEmptyDirs(folder: StorageFolder) {
    return this.storageRepository.removeEmptyDirs(StorageCore.getBaseFolder(folder));
  }

  async getVideoInterfaces(): Promise<VideoInterfaces> {
    const [dri, mali] = await Promise.all([this.getDevices(), this.hasMaliOpenCL()]);
    return { dri, mali };
  }

  /** Saves a moved file that is not an asset's; an asset's is saved by `AssetRepository.moveFile`. */
  private savePath(pathType: PathType, id: string, newPath: string, ownerId?: string) {
    switch (pathType) {
      case PersonPathType.Face: {
        if (!ownerId) {
          this.logger.warn('Unable to save person path without an owner');
          return;
        }

        return this.personRepository.update({ ownerId, personGroupId: id, thumbnailPath: newPath });
      }

      default: {
        this.logger.warn('Unexpected path type:', pathType);
        return;
      }
    }
  }

  static getNestedFolder(folder: StorageFolder, ownerId: string, filename: string): string {
    return join(StorageCore.getFolderLocation(folder, ownerId), filename.slice(0, 2), filename.slice(2, 4));
  }

  /** FL-651: where the retired video duplicate check kept up to 8 CLIP frames of a video. */
  static getLegacyVideoDuplicateFramePaths(ownerId: string, assetId: string): string[] {
    return Array.from({ length: 8 }, (_, index) =>
      StorageCore.getNestedPath(StorageFolder.Thumbnails, ownerId, `${assetId}_video_duplicate_${index}.jpeg`),
    );
  }

  static getNestedPath(folder: StorageFolder, ownerId: string, filename: string): string {
    return join(StorageCore.getNestedFolder(folder, ownerId, filename), filename);
  }

  private async getDevices() {
    try {
      return await this.storageRepository.readdir('/dev/dri');
    } catch {
      this.logger.debug('No devices found in /dev/dri.');
      return [];
    }
  }

  private async hasMaliOpenCL() {
    try {
      const [maliIcdStat, maliDeviceStat] = await Promise.all([
        this.storageRepository.stat('/etc/OpenCL/vendors/mali.icd'),
        this.storageRepository.stat('/dev/mali0'),
      ]);
      return maliIcdStat.isFile() && maliDeviceStat.isCharacterDevice();
    } catch {
      this.logger.debug('OpenCL not available for transcoding, so RKMPP acceleration will use CPU tonemapping');
      return false;
    }
  }
}
