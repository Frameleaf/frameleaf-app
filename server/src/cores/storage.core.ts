import { readHeader } from '@frameleaf/locked-crypto';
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
import { isLockedPath } from 'src/utils/locked-read.js';

/**
 * Callback pair allowing a sidecar move to displace an asset's previous sidecar while path locks are held (FL-2140).
 */
export interface DisplacedFile {
  backUp: () => Promise<boolean>;
  restore: () => Promise<void>;
}

export interface MoveRequest {
  entityId: string;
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

type LinkMoveOutcome = 'renamed' | 'cross-device' | 'exists' | 'failed';
type AssetVerificationInfo = { sizeInBytes: number; checksum: Buffer };

/** Originals and sidecars are irreplaceable and must never overwrite an unrelated file (FL-1333). */
const PROTECTED_PATH_TYPES: ReadonlySet<PathType> = new Set<PathType>([AssetPathType.Original, AssetFileType.Sidecar]);

/** Errno codes guaranteed to have failed before removing the source directory entry. */
const DEFINITE_UNLINK_REFUSALS: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);

/** Errno codes indicating the underlying filesystem does not support hard links. */
const UNSUPPORTED_LINK_CODES: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

const ensureTrailingSlash = (value: string): string => (value.endsWith('/') ? value : `${value}/`);

const sanitizeTrashFileName = (raw: string): string => {
  const cleaned = raw.replaceAll('/', '_').replaceAll('\0', '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'original';
  }
  return cleaned;
};

let singleton: StorageCore | null = null;
let configuredMediaLocation: string | undefined;

export class StorageCore {
  private readonly loggedDeferrals = new Set<string>();
  private readonly pendingDirectorySyncs = new Set<string>();

  private constructor(
    private readonly assets: AssetRepository,
    private readonly config: ConfigRepository,
    private readonly crypto: CryptoRepository,
    private readonly moves: MoveRepository,
    private readonly people: PersonRepository,
    private readonly storage: StorageRepository,
    private readonly systemMetadata: SystemMetadataRepository,
    private readonly logger: LoggingRepository,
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
  ): StorageCore {
    singleton ??= new StorageCore(
      assetRepository,
      configRepository,
      cryptoRepository,
      moveRepository,
      personRepository,
      storageRepository,
      systemMetadataRepository,
      logger,
    );
    return singleton;
  }

  static reset(): void {
    singleton = null;
  }

  static setMediaLocation(location: string): void {
    configuredMediaLocation = location;
  }

  static getMediaLocation(): string {
    if (configuredMediaLocation === undefined) {
      throw new Error('Media location is not set.');
    }
    return configuredMediaLocation;
  }

  // -------------------------------------------------------------------------
  // Deterministic storage layout paths
  // -------------------------------------------------------------------------

  static getBaseFolder(folder: StorageFolder): string {
    return join(StorageCore.getMediaLocation(), folder);
  }

  static getFolderLocation(folder: StorageFolder, userId: string): string {
    return join(StorageCore.getBaseFolder(folder), userId);
  }

  static getLibraryFolder(user: { storageLabel: string | null; id: string }): string {
    return join(StorageCore.getBaseFolder(StorageFolder.Library), user.storageLabel || user.id);
  }

  static getFileTrashPath(folderId: string, originalFileName: string): string {
    return join(StorageCore.getMediaLocation(), 'file-trash', folderId, sanitizeTrashFileName(originalFileName));
  }

  static getImportsFolder(): string {
    return join(StorageCore.getMediaLocation(), 'imports');
  }

  static getImportRoots(configured: readonly string[]) {
    return [
      { id: 'imports', path: StorageCore.getImportsFolder(), builtIn: true },
      ...configured.map((root, index) => ({ id: String(index), path: root, builtIn: false })),
    ];
  }

  static getNestedFolder(folder: StorageFolder, ownerId: string, filename: string): string {
    return join(StorageCore.getFolderLocation(folder, ownerId), filename.slice(0, 2), filename.slice(2, 4));
  }

  static getNestedPath(folder: StorageFolder, ownerId: string, filename: string): string {
    return join(StorageCore.getNestedFolder(folder, ownerId, filename), filename);
  }

  static getPersonThumbnailPath(person: PersonThumbnailPathEntity): string {
    return StorageCore.getNestedPath(StorageFolder.Thumbnails, person.ownerId, `${person.personGroupId}.jpeg`);
  }

  static getImagePath(asset: ThumbnailPathEntity, { fileType, format, isEdited }: ImagePathOptions): string {
    const suffix = isEdited ? '_edited' : '';
    return StorageCore.getNestedPath(
      StorageFolder.Thumbnails,
      asset.ownerId,
      `${asset.id}_${fileType}${suffix}.${format}`,
    );
  }

  static getEncodedVideoPath(asset: ThumbnailPathEntity): string {
    return StorageCore.getNestedPath(StorageFolder.EncodedVideo, asset.ownerId, `${asset.id}.mp4`);
  }

  static getStudioHdrProxyPath(asset: ThumbnailPathEntity, generation: string): string {
    return StorageCore.getNestedPath(
      StorageFolder.EncodedVideo,
      asset.ownerId,
      `${asset.id}-studio-hdr-${generation}.mp4`,
    );
  }

  static getHlsSessionFolder({ ownerId, sessionId }: HlsSessionFolder): string {
    return StorageCore.getNestedPath(StorageFolder.EncodedVideo, ownerId, sessionId);
  }

  static getHlsVariantFolder({ ownerId, sessionId, variantIndex }: HlsVariantFolder): string {
    return join(StorageCore.getHlsSessionFolder({ ownerId, sessionId }), String(variantIndex));
  }

  static getAndroidMotionPath(asset: ThumbnailPathEntity, uuid: string): string {
    return StorageCore.getNestedPath(StorageFolder.EncodedVideo, asset.ownerId, `${uuid}-MP.mp4`);
  }

  static isAndroidMotionPath(originalPath: string): boolean {
    return originalPath.startsWith(ensureTrailingSlash(StorageCore.getBaseFolder(StorageFolder.EncodedVideo)));
  }

  static isImmichPath(targetPath: string): boolean {
    const normalizedTarget = ensureTrailingSlash(resolve(targetPath));
    const normalizedRoot = ensureTrailingSlash(StorageCore.getMediaLocation());
    return normalizedTarget.startsWith(normalizedRoot);
  }

  static getLegacyVideoDuplicateFramePaths(ownerId: string, assetId: string): string[] {
    return Array.from({ length: 8 }, (_, idx) =>
      StorageCore.getNestedPath(StorageFolder.Thumbnails, ownerId, `${assetId}_video_duplicate_${idx}.jpeg`),
    );
  }

  // -------------------------------------------------------------------------
  // High-level file move operations
  // -------------------------------------------------------------------------

  async moveAssetImage(asset: StorageAsset, fileType: AssetFileType, format: ImageFormat): Promise<boolean> {
    const existing = getAssetFile(asset.files, fileType, { isEdited: false });
    return this.moveFile({
      entityId: asset.id,
      pathType: fileType,
      oldPath: existing?.path || null,
      newPath: StorageCore.getImagePath(asset, { fileType, format, isEdited: false }),
    });
  }

  async moveAssetVideo(asset: StorageAsset): Promise<boolean> {
    const existing = getAssetFile(asset.files, AssetFileType.EncodedVideo, { isEdited: false });
    return this.moveFile({
      entityId: asset.id,
      pathType: AssetPathType.EncodedVideo,
      oldPath: existing?.path || null,
      newPath: StorageCore.getEncodedVideoPath(asset),
    });
  }

  async movePersonFile(
    person: PersonThumbnailPathEntity & { thumbnailPath: string },
    pathType: PersonPathType,
  ): Promise<void> {
    if (pathType !== PersonPathType.Face) {
      return;
    }
    await this.moveFile({
      entityId: person.personGroupId,
      ownerId: person.ownerId,
      pathType,
      oldPath: person.thumbnailPath,
      newPath: StorageCore.getPersonThumbnailPath(person),
    });
  }

  /**
   * Crash-safe file relocation backed by the `move` ledger. Returns true only once the file resides at
   * `newPath` and its database pointer has been committed.
   */
  async moveFile(request: MoveRequest): Promise<boolean> {
    const { entityId, ownerId, pathType, oldPath, newPath, assetInfo, displaces } = request;
    if (!oldPath) {
      return false;
    }
    if (oldPath === newPath) {
      return true;
    }

    this.prepareDestinationFolders(newPath);

    const record = await this.resumeOrRecordMove(entityId, pathType, oldPath, newPath, assetInfo);
    if (!record) {
      return false;
    }

    if (pathType === AssetPathType.Original && !assetInfo) {
      this.logger.warn(`Unable to complete move. Missing asset info for ${entityId}`);
      return false;
    }

    const currentSource = record.oldPath;
    const allowOverwrite = !PROTECTED_PATH_TYPES.has(pathType);

    if (!ASSET_MOVE_PATH_TYPES.has(pathType)) {
      if (
        currentSource !== newPath &&
        !(await this.relocateNonAssetFile(currentSource, newPath, record.id, allowOverwrite, assetInfo))
      ) {
        return false;
      }
      await this.persistNonAssetPath(pathType, entityId, newPath, ownerId);
      await this.moves.delete(record.id);
      return true;
    }

    return this.relocateTrackedAssetFile({
      moveId: record.id,
      assetId: entityId,
      pathType: pathType as AssetMovePathType,
      recordedOldPath: oldPath,
      source: currentSource,
      target: newPath,
      allowOverwrite,
      assetInfo,
      displaces,
    });
  }

  ensureFolders(filePath: string): void {
    this.storage.mkdirSync(dirname(filePath));
  }

  removeEmptyDirs(folder: StorageFolder) {
    return this.storage.removeEmptyDirs(StorageCore.getBaseFolder(folder));
  }

  async getVideoInterfaces(): Promise<VideoInterfaces> {
    const [dri, mali] = await Promise.all([this.readDriDevices(), this.detectMaliOpenCL()]);
    return { dri, mali };
  }

  // -------------------------------------------------------------------------
  // Move ledger recovery & transactional asset moves
  // -------------------------------------------------------------------------

  private async resumeOrRecordMove(
    entityId: string,
    pathType: PathType,
    oldPath: string,
    newPath: string,
    assetInfo?: AssetVerificationInfo,
  ) {
    const existing = await this.moves.getByEntity(entityId, pathType);
    if (!existing) {
      return this.moves.create({ entityId, pathType, oldPath, newPath });
    }

    // A prior interrupted process may have created parent directories without fsyncing them.
    this.trackUnflushedAncestors(resolve(dirname(newPath)), StorageCore.getMediaLocation());
    this.logger.log(`Attempting to finish incomplete move: ${existing.oldPath} => ${existing.newPath}`);

    const [oldExists, newExists] = await Promise.all([
      this.storage.checkFileExists(existing.oldPath),
      this.storage.checkFileExists(existing.newPath),
    ]);
    const locatedPath = oldExists ? existing.oldPath : newExists ? existing.newPath : null;
    if (!locatedPath) {
      this.logger.warn('Unable to complete move. File does not exist at either location.');
      return null;
    }

    const foundAtDestination = locatedPath === existing.newPath;
    this.logger.log(`Found file at ${foundAtDestination ? 'new' : 'old'} location`);

    if (foundAtDestination && !(await this.verifyFileContents(existing.oldPath, existing.newPath, assetInfo))) {
      this.logger.fatal(
        'Skipping move as file verification failed, old file is missing and new file is different to what was expected',
      );
      return null;
    }

    if (existing.newPath !== newPath) {
      await this.cleanupStagedIfPresent(getStagedMovePath(existing.newPath, existing.id));
    }

    return this.moves.update(existing.id, { id: existing.id, oldPath: locatedPath, newPath });
  }

  private async relocateTrackedAssetFile(params: {
    moveId: string;
    assetId: string;
    pathType: AssetMovePathType;
    recordedOldPath: string;
    source: string;
    target: string;
    allowOverwrite: boolean;
    assetInfo?: AssetVerificationInfo;
    displaces?: DisplacedFile;
  }): Promise<boolean> {
    const { moveId, assetId, pathType, recordedOldPath, source, target, allowOverwrite, assetInfo, displaces } = params;
    const txArgs = { moveId, assetId, pathType, from: recordedOldPath, source, to: target };
    const progress = { crossDevice: false, stagedPlaced: false };

    let outcome = await this.assets.moveFile(txArgs, {
      rename: async () => {
        if (source === target) {
          return true;
        }
        const status = await this.linkMoveWithDisplacement(source, target, allowOverwrite, displaces);
        progress.crossDevice = status === 'cross-device';
        return status === 'renamed';
      },
      undo: async () => {
        if (source !== target) {
          await this.revertRename(target, source, allowOverwrite);
          await displaces?.restore();
        }
      },
      finish: () => Promise.resolve(),
    });

    if (outcome === 'failed' && progress.crossDevice) {
      const stagedPath = await this.copyAndVerifyToStaging(source, getStagedMovePath(target, moveId), assetInfo);
      if (!stagedPath) {
        return false;
      }
      try {
        outcome = await this.assets.moveFile(txArgs, {
          rename: async () => {
            progress.stagedPlaced = await this.commitStagedFile(stagedPath, target, allowOverwrite, displaces);
            return progress.stagedPlaced;
          },
          undo: async () => {
            progress.stagedPlaced = false;
            await this.revertRename(target, stagedPath, allowOverwrite);
            await displaces?.restore();
          },
          finish: () => this.unlinkSourceAfterMove(source),
        });
      } finally {
        if (!progress.stagedPlaced) {
          await this.removeStagedFile(stagedPath);
        }
      }
    }

    await this.logAssetMoveOutcome(outcome, { moveId, assetId, recordedOldPath, source, target });
    return outcome === 'moved';
  }

  private async logAssetMoveOutcome(
    outcome: Awaited<ReturnType<AssetRepository['moveFile']>>,
    ctx: { moveId: string; assetId: string; recordedOldPath: string; source: string; target: string },
  ): Promise<void> {
    const { moveId, assetId, recordedOldPath, source, target } = ctx;
    switch (outcome) {
      case 'removed': {
        this.logger.log(`Skipped moving ${recordedOldPath}: asset ${assetId} was removed`);
        return;
      }
      case 'changed': {
        this.logger.log(`Skipped moving ${recordedOldPath}: asset ${assetId} no longer uses it`);
        return;
      }
      case 'deferred': {
        this.logger.log(
          `Deferred moving ${recordedOldPath}: records that cannot change now name it; the nightly job retries`,
        );
        return;
      }
      case 'mismatched': {
        this.logDeferralOnce(
          `mismatched:${moveId}`,
          `Deferred moving ${recordedOldPath}: asset ${assetId} is mapped to another file; the move is kept until they agree`,
        );
        return;
      }
      case 'taken': {
        if (source !== recordedOldPath && (await this.assets.isPathNamedByOthers(assetId, source))) {
          this.logDeferralOnce(
            `taken-source:${moveId}`,
            `Deferred moving ${recordedOldPath}: its file was found at ${source}, but another record names ${source}; nothing is moved from there and the move is kept`,
          );
        } else {
          this.logDeferralOnce(
            `taken:${moveId}`,
            `Deferred moving ${recordedOldPath} to ${target}: another record names ${target}; the move is kept and the next run picks another name`,
          );
        }
        return;
      }
      case 'moved':
      case 'failed': {
        return;
      }
    }
  }

  private logDeferralOnce(key: string, message: string): void {
    if (this.loggedDeferrals.has(key)) {
      this.logger.debug(message);
      return;
    }
    this.loggedDeferrals.add(key);
    this.logger.warn(message);
  }

  // -------------------------------------------------------------------------
  // Atomic hard-link rename & cross-device copy-verify-sync primitives
  // -------------------------------------------------------------------------

  private async linkMove(from: string, to: string, allowOverwrite = false): Promise<LinkMoveOutcome> {
    this.logger.debug(`Attempting to rename file: ${from} => ${to}`);
    try {
      await this.storage.link(from, to);
    } catch (error: any) {
      const code = error?.code as string | undefined;
      if (code === 'EEXIST') {
        return this.resolveExistingDestination(from, to, allowOverwrite);
      }
      if (code === 'EXDEV') {
        return 'cross-device';
      }
      if (code && UNSUPPORTED_LINK_CODES.has(code)) {
        return this.renameWithoutHardLinks(from, to, allowOverwrite);
      }
      this.logger.warn(`Unable to complete move. Error linking file with code ${code} and message: ${error?.message}`);
      return 'failed';
    }

    try {
      await this.storage.unlink(from);
      return 'renamed';
    } catch (error: any) {
      this.logger.warn(`Unable to complete move. Error removing ${from} once linked at ${to}: ${error}`);
      return this.reconcileFailedUnlink(from, to, error, true);
    }
  }

  private async linkMoveWithDisplacement(
    from: string,
    to: string,
    allowOverwrite: boolean,
    displaces?: DisplacedFile,
  ): Promise<LinkMoveOutcome> {
    const initial = await this.linkMove(from, to, allowOverwrite);
    if (initial !== 'exists' || !displaces || !(await displaces.backUp())) {
      return initial;
    }
    const displaced = await this.linkMove(from, to, true);
    if (displaced !== 'renamed') {
      await displaces.restore();
    }
    return displaced;
  }

  private async reconcileFailedUnlink(
    from: string,
    to: string,
    unlinkErr: unknown,
    canRollBackLink: boolean,
  ): Promise<'renamed' | 'failed'> {
    let sameFile = false;
    try {
      sameFile = await this.storage.isOtherLinkOf(from, to);
    } catch (error: any) {
      if (error?.code === 'ENOENT' && error?.path === from) {
        this.logger.log(`Removed ${from} despite the error (${unlinkErr}): the file is at ${to}`);
        return 'renamed';
      }
      this.logger.warn(`Unable to tell whether ${from} still names the file at ${to}: ${error}`);
    }

    if (!sameFile) {
      this.logger.warn(`Keeping ${from} and ${to}: ${from} is not known to name the file still`);
      return 'failed';
    }
    if (!canRollBackLink) {
      return 'failed';
    }

    const code = (unlinkErr as { code?: string } | undefined)?.code ?? '';
    if (!DEFINITE_UNLINK_REFUSALS.has(code)) {
      this.logger.warn(`Keeping ${from} and ${to}: removing ${from} may have gone through despite the error`);
      return 'failed';
    }

    try {
      await this.storage.unlink(to);
    } catch (error: any) {
      this.logger.error(`Unable to remove ${to}, a second name of ${from}; the recorded move keeps both: ${error}`);
    }
    return 'failed';
  }

  private async resolveExistingDestination(
    from: string,
    to: string,
    allowOverwrite: boolean,
  ): Promise<LinkMoveOutcome> {
    if (await this.checkHardLinkMatch(from, to)) {
      this.logger.log(`Finishing an interrupted move: ${from} is linked at ${to} already`);
      try {
        await this.storage.unlink(from);
        return 'renamed';
      } catch (error: any) {
        this.logger.warn(`Unable to complete move. Error removing ${from}, linked at ${to} already: ${error}`);
        return this.reconcileFailedUnlink(from, to, error, false);
      }
    }
    if (allowOverwrite) {
      this.logger.log(`Replacing ${to}, a leftover file that can be made again or has a copy`);
      return this.directRename(from, to);
    }
    this.logger.warn(`Unable to move ${from} to ${to}: another file is already there and is never replaced`);
    return 'exists';
  }

  private async renameWithoutHardLinks(from: string, to: string, allowOverwrite: boolean): Promise<LinkMoveOutcome> {
    if (!allowOverwrite && (await this.storage.checkFileExists(to))) {
      this.logger.warn(`Unable to move ${from} to ${to}: another file is already there and is never replaced`);
      return 'exists';
    }
    return this.directRename(from, to);
  }

  private async directRename(from: string, to: string): Promise<'renamed' | 'cross-device' | 'failed'> {
    try {
      await this.storage.rename(from, to);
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

  private async checkHardLinkMatch(first: string, second: string): Promise<boolean> {
    try {
      return await this.storage.isOtherLinkOf(first, second);
    } catch (error: any) {
      this.logger.warn(`Unable to compare ${first} with ${second}: ${error}`);
      return false;
    }
  }

  private async revertRename(from: string, to: string, allowOverwrite: boolean): Promise<void> {
    const status = await this.linkMove(from, to, allowOverwrite);
    if (status !== 'renamed') {
      this.logger.warn(`Unable to move ${from} back to ${to} (${status}); the recorded move finishes it`);
    }
  }

  private async copyAndVerifyToStaging(
    source: string,
    staged: string,
    assetInfo?: AssetVerificationInfo,
  ): Promise<string | undefined> {
    this.logger.debug('Unable to rename file. Falling back to copy, verify and delete');
    await this.cleanupStagedIfPresent(staged);
    try {
      await this.storage.copyFile(source, staged, constants.COPYFILE_EXCL);
      if (!(await this.verifyFileContents(source, staged, assetInfo))) {
        this.logger.warn(`Skipping move: the copy does not match ${source}`);
        await this.removeStagedFile(staged);
        return undefined;
      }
      const { atime, mtime } = await this.storage.stat(source);
      await this.storage.utimes(staged, atime, mtime);
      await this.storage.syncFile(staged);
      return staged;
    } catch (error: any) {
      this.logger.warn(`Unable to copy ${source} for its move: ${error}`);
      await this.removeStagedFile(staged);
      return undefined;
    }
  }

  private async commitStagedFile(
    staged: string,
    target: string,
    allowOverwrite: boolean,
    displaces?: DisplacedFile,
  ): Promise<boolean> {
    if ((await this.linkMoveWithDisplacement(staged, target, allowOverwrite, displaces)) !== 'renamed') {
      return false;
    }
    try {
      await this.storage.syncDirectory(dirname(target));
      await this.syncPendingAncestors(target);
      return true;
    } catch (error: any) {
      this.logger.warn(`Unable to complete move. Error flushing ${dirname(target)} to disk: ${error}`);
      await this.revertRename(target, staged, allowOverwrite);
      await displaces?.restore();
      return false;
    }
  }

  private async removeStagedFile(staged: string): Promise<void> {
    try {
      await this.storage.unlink(staged);
    } catch (error: any) {
      this.logger.warn(`Unable to remove the temporary copy ${staged}: ${error}`);
    }
  }

  private async cleanupStagedIfPresent(staged: string): Promise<void> {
    try {
      await this.storage.unlinkIfExists(staged);
    } catch (error: any) {
      this.logger.warn(`Unable to remove the temporary copy ${staged}: ${error}`);
    }
  }

  private async unlinkSourceAfterMove(source: string): Promise<void> {
    try {
      await this.storage.unlink(source);
    } catch (error: any) {
      this.logger.warn(`Unable to delete old file, it will now no longer be tracked by Frameleaf: ${error.message}`);
    }
  }

  private async relocateNonAssetFile(
    source: string,
    target: string,
    moveId: string,
    allowOverwrite: boolean,
    assetInfo?: AssetVerificationInfo,
  ): Promise<boolean> {
    const attempt = await this.linkMove(source, target, allowOverwrite);
    if (attempt !== 'cross-device') {
      return attempt === 'renamed';
    }
    const staged = await this.copyAndVerifyToStaging(source, getStagedMovePath(target, moveId), assetInfo);
    if (!staged) {
      return false;
    }
    if (!(await this.commitStagedFile(staged, target, allowOverwrite))) {
      await this.removeStagedFile(staged);
      return false;
    }
    await this.unlinkSourceAfterMove(source);
    return true;
  }

  private async verifyFileContents(
    sourcePath: string,
    candidatePath: string,
    assetInfo?: AssetVerificationInfo,
  ): Promise<boolean> {
    if (assetInfo && (await isLockedPath(candidatePath))) {
      // FL-721: `assetInfo` describes the photo, not the encrypted file that holds it
      if (await this.storage.checkFileExists(sourcePath)) {
        return this.verifyFileContents(sourcePath, candidatePath);
      }
      // the move was a rename, so the file only has to be the photo's
      const { plaintextLength } = await readHeader(candidatePath);
      if (plaintextLength !== assetInfo.sizeInBytes) {
        this.logger.warn(
          `Unable to complete move. File size mismatch: ${plaintextLength} !== ${assetInfo.sizeInBytes}`,
        );
        return false;
      }
      return true;
    }

    const candidateStat = await this.storage.stat(candidatePath);
    const expectedSize = assetInfo ? assetInfo.sizeInBytes : (await this.storage.stat(sourcePath)).size;
    const actualSize = candidateStat.size;

    this.logger.debug(`File size check: ${actualSize} === ${expectedSize}`);
    if (actualSize !== expectedSize) {
      this.logger.warn(`Unable to complete move. File size mismatch: ${actualSize} !== ${expectedSize}`);
      return false;
    }

    const expectedDigest = assetInfo ? assetInfo.checksum : await this.crypto.hashFile(sourcePath, 'sha256');
    const actualDigest = assetInfo
      ? await this.crypto.hashFileMatching(candidatePath, expectedDigest)
      : await this.crypto.hashFile(candidatePath, 'sha256');

    if (!actualDigest.equals(expectedDigest)) {
      this.logger.warn(
        `Unable to complete move. File checksum mismatch: ${actualDigest.toString('base64')} !== ${expectedDigest.toString('base64')}`,
      );
      return false;
    }

    this.logger.debug(
      `File checksum check: ${actualDigest.toString('base64')} === ${expectedDigest.toString('base64')}`,
    );
    return true;
  }

  // -------------------------------------------------------------------------
  // Directory durability & hardware device inspection
  // -------------------------------------------------------------------------

  private prepareDestinationFolders(targetPath: string): void {
    const destinationDir = resolve(dirname(targetPath));
    try {
      const firstCreated = this.storage.mkdirSync(destinationDir);
      if (firstCreated) {
        this.trackUnflushedAncestors(destinationDir, dirname(resolve(firstCreated)));
      }
    } catch (error) {
      this.trackUnflushedAncestors(destinationDir, StorageCore.getMediaLocation());
      throw error;
    }
  }

  private trackUnflushedAncestors(leafDir: string, existingBoundary: string): void {
    let dir = leafDir;
    while (dir !== existingBoundary && dir !== dirname(dir)) {
      this.pendingDirectorySyncs.add(dir);
      dir = dirname(dir);
    }
  }

  private async syncPendingAncestors(targetFile: string): Promise<void> {
    let dir = resolve(dirname(targetFile));
    while (dir !== dirname(dir)) {
      if (this.pendingDirectorySyncs.has(dir)) {
        await this.storage.syncDirectory(dirname(dir));
        this.pendingDirectorySyncs.delete(dir);
      }
      dir = dirname(dir);
    }
  }

  private persistNonAssetPath(pathType: PathType, id: string, newPath: string, ownerId?: string) {
    if (pathType === PersonPathType.Face) {
      if (!ownerId) {
        this.logger.warn('Unable to save person path without an owner');
        return;
      }
      return this.people.update({ ownerId, personGroupId: id, thumbnailPath: newPath });
    }
    this.logger.warn('Unexpected path type:', pathType);
    return;
  }

  private async readDriDevices(): Promise<string[]> {
    try {
      return await this.storage.readdir('/dev/dri');
    } catch {
      this.logger.debug('No devices found in /dev/dri.');
      return [];
    }
  }

  private async detectMaliOpenCL(): Promise<boolean> {
    try {
      const [icdStat, devStat] = await Promise.all([
        this.storage.stat('/etc/OpenCL/vendors/mali.icd'),
        this.storage.stat('/dev/mali0'),
      ]);
      return icdStat.isFile() && devStat.isCharacterDevice();
    } catch {
      this.logger.debug('OpenCL not available for transcoding, so RKMPP acceleration will use CPU tonemapping');
      return false;
    }
  }
}
