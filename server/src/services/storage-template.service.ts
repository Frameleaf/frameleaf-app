import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import handlebar from 'handlebars';
import { DateTime } from 'luxon';
import { type Stats, constants } from 'node:fs';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { PendingAssetMove } from 'src/repositories/move.repository.js';
import type { JobOf, StorageAsset } from 'src/types.js';
import { DisplacedFile, StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { ConfigTemplateStorageOptionDto } from 'src/dtos/config.dto.js';
import { StorageMigrationStatusResponseDto } from 'src/dtos/queue.dto.js';
import {
  AssetFileType,
  AssetPathType,
  AssetType,
  DatabaseLock,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import { advanceJobProgress, jobFailed } from 'src/queue/context.js';
import { BaseService } from 'src/services/base.service.js';
import { getAssetFile } from 'src/utils/asset.util.js';
import { fileIdentity } from 'src/utils/file-trash.js';
import { getFilenameExtension, getLivePhotoMotionFilename } from 'src/utils/file.js';

const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const DUPLICATE_SUFFIX_PATTERN = /^\+\d+$/;
const CLEANUP_BATCH_SIZE = 16;

const EXTENSION_ALIASES: Record<string, string> = {
  jpeg: 'jpg',
  jpe: 'jpg',
  tif: 'tiff',
  '3gpp': '3gp',
  mpeg: 'mpg',
  mpe: 'mpg',
  m2ts: 'mts',
  m2t: 'mts',
};

const STORAGE_DATE_TOKENS = {
  secondOptions: ['s', 'ss', 'SSS'],
  minuteOptions: ['m', 'mm'],
  dayOptions: ['d', 'dd'],
  weekOptions: ['W', 'WW'],
  hourOptions: ['h', 'hh', 'H', 'HH'],
  yearOptions: ['y', 'yy'],
  monthOptions: ['M', 'MM', 'MMM', 'MMMM'],
};

const ALL_DATE_TOKENS = Object.values(STORAGE_DATE_TOKENS).flat();

const STORAGE_TEMPLATE_PRESETS = [
  '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}',
  '{{y}}/{{MM}}-{{dd}}/{{filename}}',
  '{{y}}/{{MMMM}}-{{dd}}/{{filename}}',
  '{{y}}/{{MM}}/{{filename}}',
  '{{y}}/{{#if album}}{{album}}{{else}}Other/{{MM}}{{/if}}/{{filename}}',
  '{{#if album}}{{album-startDate-y}}/{{album}}{{else}}{{y}}/Other/{{MM}}{{/if}}/{{filename}}',
  '{{y}}/{{MMM}}/{{filename}}',
  '{{y}}/{{MMMM}}/{{filename}}',
  '{{y}}/{{MM}}/{{dd}}/{{filename}}',
  '{{y}}/{{MMMM}}/{{dd}}/{{filename}}',
  '{{y}}/{{y}}-{{MM}}/{{y}}-{{MM}}-{{dd}}/{{filename}}',
  '{{y}}-{{MM}}-{{dd}}/{{filename}}',
  '{{y}}-{{MMM}}-{{dd}}/{{filename}}',
  '{{y}}-{{MMMM}}-{{dd}}/{{filename}}',
  '{{y}}/{{y}}-{{MM}}/{{filename}}',
  '{{y}}/{{y}}-{{WW}}/{{filename}}',
  '{{y}}/{{y}}-{{MM}}-{{dd}}/{{assetId}}',
  '{{y}}/{{y}}-{{MM}}/{{assetId}}',
  '{{y}}/{{y}}-{{WW}}/{{assetId}}',
  '{{album}}/{{filename}}',
  '{{make}}/{{model}}/{{lensModel}}/{{filename}}',
];

export interface MoveAssetMetadata {
  storageLabel: string | null;
  filename: string;
}

interface CompiledStorageTemplate {
  raw: string;
  compiled: HandlebarsTemplateDelegate<Record<string, string>>;
  needsAlbum: boolean;
  needsAlbumMetadata: boolean;
}

interface RenderContext {
  asset: StorageAsset;
  filename: string;
  extension: string;
  albumName: string | null;
  albumStartDate: Date | null;
  albumEndDate: Date | null;
  make: string | null;
  model: string | null;
  lensModel: string | null;
}

type FileProbeState = 'present' | 'missing' | 'unknown';

const normalizeExtension = (rawExtension: string | undefined): string => {
  const lower = rawExtension?.toLowerCase();
  if (!lower) {
    return lower as unknown as string;
  }
  return EXTENSION_ALIASES[lower] ?? lower;
};

const isPathEscapingRoot = (rootPath: string, candidatePath: string): boolean => {
  const relative = path.relative(rootPath, candidatePath);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

const isAlreadyDeduplicatedPath = (sourcePath: string, basePath: string, extension: string): boolean => {
  const suffix = `.${extension}`;
  if (!sourcePath.startsWith(basePath) || !sourcePath.endsWith(suffix)) {
    return false;
  }
  const middle = sourcePath.slice(basePath.length, sourcePath.length - suffix.length);
  return DUPLICATE_SUFFIX_PATTERN.test(middle);
};

const compileStorageTemplate = (raw: string): CompiledStorageTemplate => ({
  raw,
  compiled: handlebar.compile(raw, { knownHelpers: undefined, strict: true }),
  needsAlbum: raw.includes('album'),
  needsAlbumMetadata: raw.includes('album-startDate') || raw.includes('album-endDate'),
});

const renderStorageTemplate = (
  compiled: HandlebarsTemplateDelegate<Record<string, string>>,
  ctx: RenderContext,
): string => {
  const { filename, extension, asset, albumName, albumStartDate, albumEndDate, make, model, lensModel } = ctx;
  const sanitizedAlbum = (albumName && sanitize(albumName.replaceAll(/\.+/g, ''))) || '';

  const values: Record<string, string> = {
    filename,
    ext: extension,
    filetype: asset.type === AssetType.Image ? 'IMG' : 'VID',
    filetypefull: asset.type === AssetType.Image ? 'IMAGE' : 'VIDEO',
    assetId: asset.id,
    assetIdShort: asset.id.slice(-12),
    album: sanitizedAlbum,
    make: make ?? '',
    model: model ?? '',
    lensModel: lensModel ?? '',
  };

  const created = DateTime.fromJSDate(asset.fileCreatedAt);
  const albumStart = albumName && albumStartDate ? DateTime.fromJSDate(albumStartDate) : undefined;
  const albumEnd = albumName && albumEndDate ? DateTime.fromJSDate(albumEndDate) : undefined;

  for (const token of ALL_DATE_TOKENS) {
    values[token] = created.toFormat(token);
    values[`album-startDate-${token}`] = albumStart?.toFormat(token) ?? '';
    values[`album-endDate-${token}`] = albumEnd?.toFormat(token) ?? '';
  }

  return compiled(values).replaceAll(/\/{2,}/gm, '/');
};

@Injectable()
export class StorageTemplateService extends BaseService {
  private compiledTemplate: CompiledStorageTemplate | null = null;

  private get activeTemplate(): CompiledStorageTemplate {
    if (!this.compiledTemplate) {
      throw new Error('Template not initialized');
    }
    return this.compiledTemplate;
  }

  @OnEvent({ name: 'ConfigInit' })
  onConfigInit({ newConfig }: ArgOf<'ConfigInit'>): void {
    const rawTemplate = newConfig.storageTemplate.template;
    if (!this.compiledTemplate || rawTemplate !== this.compiledTemplate.raw) {
      this.logger.debug(`Compiling new storage template: ${rawTemplate}`);
      this.compiledTemplate = compileStorageTemplate(rawTemplate);
    }
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>): void {
    this.onConfigInit({ newConfig });
  }

  @OnEvent({ name: 'ConfigValidate' })
  onConfigValidate({ newConfig }: ArgOf<'ConfigValidate'>): void {
    try {
      const { compiled } = compileStorageTemplate(newConfig.storageTemplate.template);
      renderStorageTemplate(compiled, {
        asset: {
          fileCreatedAt: new Date(),
          originalPath: '/upload/test/IMG_123.jpg',
          type: AssetType.Image,
          id: 'd587e44b-f8c0-4832-9ba3-43268bbf5d4e',
        } as StorageAsset,
        filename: 'IMG_123',
        extension: 'jpg',
        albumName: 'album',
        albumStartDate: new Date(),
        albumEndDate: new Date(),
        make: 'FUJIFILM',
        model: 'X-T50',
        lensModel: 'XF27mm F2.8 R WR',
      });
    } catch (error) {
      this.logger.warn(`Storage template validation failed: ${JSON.stringify(error)}`);
      throw new Error('Invalid storage template', { cause: error });
    }
  }

  getStorageTemplateOptions(): ConfigTemplateStorageOptionDto {
    return { ...STORAGE_DATE_TOKENS, presetOptions: STORAGE_TEMPLATE_PRESETS };
  }

  async getMigrationStatus(): Promise<StorageMigrationStatusResponseDto> {
    const { storageTemplate } = await this.getConfig({ withCache: false });
    const queue = QueueName.StorageTemplateMigration;
    const [isActive, isPaused, hasUnfinishedWork, statistics, candidates] = await Promise.all([
      this.jobRepository.isActive(queue),
      this.jobRepository.isPaused(queue),
      this.jobRepository.hasUnfinishedWork(queue),
      this.jobRepository.getJobCounts(queue),
      this.assetRepository.countUploadedOriginals(),
    ]);

    return {
      enabled: storageTemplate.enabled,
      template: storageTemplate.template,
      isActive,
      isPaused,
      hasUnfinishedWork,
      statistics,
      candidates,
    };
  }

  async runMigration(): Promise<StorageMigrationStatusResponseDto> {
    const { storageTemplate } = await this.getConfig({ withCache: false });
    if (!storageTemplate.enabled) {
      throw new BadRequestException('The storage template is turned off');
    }

    const queue = QueueName.StorageTemplateMigration;
    if (await this.jobRepository.isActive(queue)) {
      throw new ConflictException('A storage migration is already running');
    }

    await this.eventRepository.emit('QueueStart', { name: queue });
    await this.jobRepository.queue({ name: JobName.StorageTemplateMigration });
    return this.getMigrationStatus();
  }

  @OnEvent({ name: 'AssetMetadataExtracted' })
  async onAssetMetadataExtracted({ source, assetId }: ArgOf<'AssetMetadataExtracted'>): Promise<void> {
    const { storageTemplate } = await this.getConfig({ withCache: true });
    if (!storageTemplate.enabled) {
      if (source === 'upload' || source === 'copy') {
        // FL-2033: on-demand libraries skip queueing thumbnail jobs during import and proceed straight to follow-ups.
        if (await this.assetRepository.getForOnDemandThumbnail(assetId)) {
          await this.eventRepository.emit('OnDemandAssetReady', { id: assetId, source });
          return;
        }
        await this.jobRepository.queue({ name: JobName.AssetGenerateThumbnails, data: { source, id: assetId } });
      }
      return;
    }

    await this.jobRepository.queue({ name: JobName.StorageTemplateMigrationSingle, data: { source, id: assetId } });
  }

  @OnJob({ name: JobName.StorageTemplateMigrationSingle, queue: QueueName.StorageTemplateMigration })
  async handleMigrationSingle({ id }: JobOf<JobName.StorageTemplateMigrationSingle>): Promise<JobStatus> {
    const { storageTemplate } = await this.getConfig({ withCache: true });
    if (!storageTemplate.enabled) {
      return JobStatus.Skipped;
    }

    const asset = await this.assetJobRepository.getForStorageTemplateJob(id);
    if (!asset) {
      return JobStatus.Skipped;
    }

    const user = await this.userRepository.get(asset.ownerId, {});
    const storageLabel = user?.storageLabel || null;
    const filename = asset.originalFileName || asset.id;

    await this.moveAsset(asset, { storageLabel, filename });

    if (asset.livePhotoVideoId) {
      const motionAsset = await this.assetJobRepository.getForStorageTemplateJob(asset.livePhotoVideoId, {
        includeHidden: true,
      });
      if (!motionAsset) {
        return jobFailed('The video part of this Live Photo was not found, so it was not moved');
      }
      const motionFilename = getLivePhotoMotionFilename(filename, motionAsset.originalPath);
      await this.moveAsset(motionAsset, { storageLabel, filename: motionFilename }, asset);
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.StorageTemplateMigration, queue: QueueName.StorageTemplateMigration })
  async handleMigration(): Promise<JobStatus> {
    this.logger.log('Starting storage template migration');
    const { storageTemplate } = await this.getConfig({ withCache: true });
    if (!storageTemplate.enabled) {
      this.logger.log('Storage template migration disabled, skipping');
      return JobStatus.Skipped;
    }

    await this.moveRepository.cleanMoveHistory();

    const ownerLabels = new Map(
      (await this.userRepository.getList()).map(({ id, storageLabel }) => [id, storageLabel || null]),
    );

    for await (const asset of this.assetJobRepository.streamForStorageTemplateJob()) {
      const storageLabel = ownerLabels.get(asset.ownerId) ?? null;
      const filename = asset.originalFileName || asset.id;
      await this.moveAsset(asset, { storageLabel, filename });

      if (asset.livePhotoVideoId) {
        const motionAsset = await this.assetJobRepository.getForStorageTemplateJob(asset.livePhotoVideoId, {
          includeHidden: true,
        });
        if (motionAsset) {
          const motionFilename = getLivePhotoMotionFilename(filename, motionAsset.originalPath);
          await this.moveAsset(motionAsset, { storageLabel, filename: motionFilename }, asset);
        }
      }

      advanceJobProgress(1);
    }

    this.logger.debug('Cleaning up empty directories...');
    await this.storageRepository.removeEmptyDirs(StorageCore.getBaseFolder(StorageFolder.Library));
    this.logger.log('Finished storage template migration');

    return JobStatus.Success;
  }

  /**
   * Requeues deferred or interrupted storage moves during nightly maintenance, dropping records
   * that are already complete or permanently unresolvable while keeping records blocked on offline mounts.
   */
  @OnEvent({ name: 'NightlyDatabaseCleanup' })
  async onNightlyDatabaseCleanup(): Promise<void> {
    try {
      const pendingMoves = await this.moveRepository.getPendingAssetMoves();
      const originalAssetIds = new Set<string>();
      const generatedAssetIds = new Set<string>();
      const completedMoves: PendingAssetMove[] = [];
      const reachabilityCache = new Map<string, Promise<boolean>>();

      for (let start = 0; start < pendingMoves.length; start += CLEANUP_BATCH_SIZE) {
        const batch = pendingMoves.slice(start, start + CLEANUP_BATCH_SIZE);
        const evaluated = await Promise.all(
          batch.map(async (move) => {
            const isTemplateMove = move.pathType === AssetPathType.Original || move.pathType === AssetFileType.Sidecar;
            const finished = await this.isMoveFinished(move, isTemplateMove, reachabilityCache);
            return { move, isTemplateMove, finished };
          }),
        );

        for (const { move, isTemplateMove, finished } of evaluated) {
          if (finished) {
            completedMoves.push(move);
          } else if (isTemplateMove) {
            originalAssetIds.add(move.entityId);
          } else {
            generatedAssetIds.add(move.entityId);
          }
        }
      }

      if (completedMoves.length > 0) {
        this.logger.log(`Forgetting ${completedMoves.length} recorded storage moves that cannot finish`);
        await this.moveRepository.deleteMoves(completedMoves);
      }

      await this.jobRepository.queueAll([
        ...[...originalAssetIds].map((id) => ({ name: JobName.StorageTemplateMigrationSingle as const, data: { id } })),
        ...[...generatedAssetIds].map((id) => ({ name: JobName.AssetFileMigration as const, data: { id } })),
      ]);
    } catch (error: any) {
      this.logger.warn(`Pending storage moves deferred: ${error}`);
    }
  }

  @OnEvent({ name: 'AssetDelete' })
  async handleMoveHistoryCleanup({ assetId }: ArgOf<'AssetDelete'>): Promise<void> {
    this.logger.debug(`Cleaning up move history for asset ${assetId}`);
    await this.moveRepository.cleanMoveHistorySingle(assetId);
  }

  async moveAsset(asset: StorageAsset, metadata: MoveAssetMetadata, stillPhoto?: StorageAsset): Promise<void> {
    if (asset.isExternal || StorageCore.isAndroidMotionPath(asset.originalPath)) {
      return;
    }

    // FL-2223: a sidecar write for the asset holds its sidecar lock from reading the paths until the file is written;
    // the move waits for it, and the write that follows reads the moved paths (a first import's new photo).
    return this.databaseRepository.withLock(DatabaseLock.StorageTemplateMigration, () =>
      this.databaseRepository.withAssetSidecarSessionLock(asset.id, async (kysely) => {
        // an asset gone since is left to the move's own transaction, as before
        const current = await this.assetJobRepository.getStorageTemplatePaths(asset.id, kysely);
        await this.moveAssetFiles(current ? { ...asset, ...current } : asset, metadata, stillPhoto);
      }),
    );
  }

  private async moveAssetFiles(
    asset: StorageAsset,
    metadata: MoveAssetMetadata,
    stillPhoto?: StorageAsset,
  ): Promise<void> {
    const { id, originalPath: oldPath, checksum, fileSizeInByte, physicalOriginalFileId } = asset;
    const newPath = await this.resolveTemplatePath(asset, metadata, stillPhoto);

    if (!fileSizeInByte) {
      this.logger.error(`Asset ${id} missing exif info, skipping storage template migration`);
      return;
    }

    try {
      const isSharedNonCanonical =
        Boolean(physicalOriginalFileId) &&
        !(await this.physicalFileRepository.isOriginalCanonical(id, physicalOriginalFileId!));

      let moved = true;
      if (isSharedNonCanonical) {
        if (asset.libraryPath !== newPath) {
          await this.assetRepository.update({ id, libraryPath: newPath });
        }
      } else {
        moved = await this.storageCore.moveFile({
          entityId: id,
          pathType: AssetPathType.Original,
          oldPath,
          newPath,
          assetInfo: { sizeInBytes: fileSizeInByte, checksum },
        });
        if (moved) {
          await this.physicalFileRepository.updateOriginalPhysicalPathForAsset(id, newPath);
        }
      }

      const sidecarPath = getAssetFile(asset.files, AssetFileType.Sidecar, { isEdited: false })?.path;
      if (sidecarPath && moved && !isSharedNonCanonical) {
        const sidecarTarget = `${newPath}.xmp`;
        const sidecarMoved = await this.storageCore.moveFile({
          entityId: id,
          pathType: AssetFileType.Sidecar,
          oldPath: sidecarPath,
          newPath: sidecarTarget,
          displaces: await this.buildFormerSidecarDisplacement(asset, sidecarPath, sidecarTarget),
        });
        if (sidecarMoved && sidecarPath !== sidecarTarget) {
          await this.pruneEmptyUploadFolders(asset.ownerId, sidecarPath);
        }
      }

      if (moved && !isSharedNonCanonical && oldPath !== newPath) {
        await this.pruneEmptyUploadFolders(asset.ownerId, oldPath);
      }
    } catch (error: any) {
      this.logger.error(`Problem applying storage template`, error?.stack, { id, oldPath, newPath });
    }
  }

  private async isMoveFinished(
    move: PendingAssetMove,
    isTemplateMove: boolean,
    reachabilityCache?: Map<string, Promise<boolean>>,
  ): Promise<boolean> {
    if (!move.assetExists || move.currentPath === move.newPath) {
      return true;
    }

    if (
      isTemplateMove &&
      (move.isExternal || (move.originalPath !== null && StorageCore.isAndroidMotionPath(move.originalPath)))
    ) {
      return true;
    }

    const checkReachable = (filePath: string): Promise<boolean> => {
      if (!reachabilityCache) {
        return this.isMediaFolderReachable(filePath);
      }
      const dirKey = path.dirname(filePath);
      let pending = reachabilityCache.get(dirKey);
      if (!pending) {
        pending = this.isMediaFolderReachable(filePath);
        reachabilityCache.set(dirKey, pending);
      }
      return pending;
    };

    for (const candidate of [move.oldPath, move.newPath]) {
      if ((await this.probeFileState(candidate)) !== 'missing' || !(await checkReachable(candidate))) {
        return false;
      }
    }

    return true;
  }

  private async probeFileState(filePath: string): Promise<FileProbeState> {
    try {
      await this.storageRepository.stat(filePath);
      return 'present';
    } catch (error: any) {
      return error?.code === 'ENOENT' ? 'missing' : 'unknown';
    }
  }

  private async isMediaFolderReachable(filePath: string): Promise<boolean> {
    for (const folder of Object.values(StorageFolder)) {
      const base = StorageCore.getBaseFolder(folder);
      if (filePath.startsWith(`${base}/`)) {
        return (await this.probeFileState(path.join(base, '.frameleaf'))) === 'present';
      }
    }
    return false;
  }

  /**
   * Builds a backup/restore handler when moving an uploaded replacement sidecar over the photo's
   * previous sidecar file, preserving a `.former.xmp` copy in the upload folder if safe to displace.
   */
  private async buildFormerSidecarDisplacement(
    { id, ownerId }: StorageAsset,
    sidecarPath: string,
    targetPath: string,
  ): Promise<DisplacedFile | undefined> {
    const { dir, name, ext } = path.parse(sidecarPath);
    const expectedUploadDir = path.resolve(StorageCore.getNestedFolder(StorageFolder.Upload, ownerId, id));
    const isUploadedReplacement =
      ext === '.xmp' &&
      name.startsWith(`${id}-`) &&
      UUID_PATTERN.test(name.slice(id.length + 1)) &&
      path.resolve(dir) === expectedUploadDir;

    const own = isUploadedReplacement ? await this.assetRepository.getOwnSidecar(id, sidecarPath, targetPath) : null;
    if (!own || own.updatedAt <= own.createdAt) {
      return undefined;
    }

    const backupPath = path.join(dir, `${name}.former.xmp`);
    let displacedKey: string | undefined;
    let displacedStats: Stats | undefined;

    return {
      backUp: async () => {
        try {
          const before = await fileIdentity(this.storageRepository, targetPath);
          displacedStats = await this.storageRepository.stat(targetPath);
          if (!before || displacedStats.mtime >= own.updatedAt) {
            this.logger.warn(`Keeping ${targetPath}: it changed after the sidecar of asset ${id} was replaced`);
            return false;
          }

          await this.storageRepository.copyFile(targetPath, backupPath);
          await this.storageRepository.utimes(backupPath, displacedStats.atime, displacedStats.mtime);
          await this.storageRepository.syncFile(backupPath);

          if ((await fileIdentity(this.storageRepository, targetPath))?.key !== before.key) {
            this.logger.warn(`Keeping ${targetPath}: it changed while it was copied`);
            await this.storageRepository.unlinkIfExists(backupPath);
            return false;
          }

          displacedKey = before.key;
          this.logger.log(
            `Replacing ${targetPath}, the former sidecar of asset ${id}; a copy is kept at ${backupPath}`,
          );
          return true;
        } catch (error) {
          this.logger.warn(`Keeping ${targetPath}: the former sidecar of asset ${id} could not be copied: ${error}`);
          return false;
        }
      },
      restore: async () => {
        try {
          const current = await fileIdentity(this.storageRepository, targetPath);
          if (current?.key !== displacedKey) {
            await this.storageRepository.copyFile(backupPath, targetPath, constants.COPYFILE_EXCL);
            await this.storageRepository.utimes(targetPath, displacedStats!.atime, displacedStats!.mtime);
          }
          await this.storageRepository.unlinkIfExists(backupPath);
        } catch (error) {
          this.logger.warn(`The former sidecar of asset ${id} stays at ${backupPath}: ${error}`);
        }
      },
    };
  }

  private async pruneEmptyUploadFolders(ownerId: string, oldPath: string): Promise<void> {
    const userUploadRoot = path.resolve(StorageCore.getFolderLocation(StorageFolder.Upload, ownerId));
    let dir = path.dirname(path.resolve(oldPath));
    if (path.dirname(path.dirname(dir)) !== userUploadRoot) {
      return;
    }

    while (dir !== userUploadRoot && (await this.storageRepository.removeDirIfEmpty(dir))) {
      dir = path.dirname(dir);
    }
  }

  private async resolveTemplatePath(
    asset: StorageAsset,
    metadata: MoveAssetMetadata,
    stillPhoto?: StorageAsset,
  ): Promise<string> {
    const { storageLabel, filename } = metadata;

    try {
      const source = asset.originalPath;
      const baseFilename = path.basename(filename, getFilenameExtension(filename));
      const rawExt = getFilenameExtension(source).split('.').pop();
      const sanitizedFilename = sanitize(path.basename(baseFilename, `.${rawExt}`));
      const extension = normalizeExtension(rawExt);
      const rootPath = StorageCore.getLibraryFolder({ id: asset.ownerId, storageLabel });

      const metadataAsset = stillPhoto || asset;
      const { albumName, albumStartDate, albumEndDate } = await this.loadAlbumContext(metadataAsset);

      const renderedRelativePath = renderStorageTemplate(this.activeTemplate.compiled, {
        asset: metadataAsset,
        filename: sanitizedFilename,
        extension,
        albumName,
        albumStartDate,
        albumEndDate,
        make: metadataAsset.make,
        model: metadataAsset.model,
        lensModel: metadataAsset.lensModel,
      });

      const fullBasePath = path.normalize(path.join(rootPath, renderedRelativePath));
      let destination = `${fullBasePath}.${extension}`;

      if (isPathEscapingRoot(rootPath, destination)) {
        this.logger.warn(
          `Skipped attempt to access an invalid path: ${fullBasePath}. Path should start with ${rootPath}`,
        );
        return source;
      }

      if (source === destination || isAlreadyDeduplicatedPath(source, fullBasePath, extension)) {
        return source;
      }

      let duplicateIndex = 0;
      while (true) {
        const existsOnDisk = await this.storageRepository.checkFileExists(destination);
        const availableOnDisk = !existsOnDisk || (await this.isSameUnderlyingFile(source, destination));
        if (availableOnDisk && !(await this.assetRepository.isPathNamedByOthers(asset.id, destination))) {
          return destination;
        }
        duplicateIndex++;
        destination = `${fullBasePath}+${duplicateIndex}.${extension}`;
      }
    } catch (error: any) {
      this.logger.error(`Unable to get template path for ${filename}: ${error}`);
      return asset.originalPath;
    }
  }

  private async loadAlbumContext(asset: StorageAsset): Promise<{
    albumName: string | null;
    albumStartDate: Date | null;
    albumEndDate: Date | null;
  }> {
    if (!this.activeTemplate.needsAlbum) {
      return { albumName: null, albumStartDate: null, albumEndDate: null };
    }

    const albums = await this.albumRepository.getByAssetId(asset.ownerId, asset.id);
    const firstAlbum = albums?.[0];
    if (!firstAlbum) {
      return { albumName: null, albumStartDate: null, albumEndDate: null };
    }

    const albumName = firstAlbum.albumName || null;
    if (!this.activeTemplate.needsAlbumMetadata) {
      return { albumName, albumStartDate: null, albumEndDate: null };
    }

    const [albumMeta] = await this.albumRepository.getMetadataForIds([firstAlbum.id]);
    return {
      albumName,
      albumStartDate: albumMeta?.startDate || null,
      albumEndDate: albumMeta?.endDate || null,
    };
  }

  private async isSameUnderlyingFile(originalPath: string, candidatePath: string): Promise<boolean> {
    try {
      return await this.storageRepository.isOtherLinkOf(originalPath, candidatePath);
    } catch (error: any) {
      this.logger.debug(`Unable to compare ${candidatePath} with ${originalPath}: ${error}`);
      return false;
    }
  }
}
