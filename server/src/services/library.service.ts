import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import picomatch from 'picomatch';
import type { Insertable, Updateable } from 'kysely';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { LibraryRemovalCounts } from 'src/repositories/library.repository.js';
import type { AssetTable } from 'src/schema/tables/asset.table.js';
import type { LibraryTable } from 'src/schema/tables/library.table.js';
import type { JobOf } from 'src/types.js';
import { JOBS_LIBRARY_PAGINATION_SIZE } from 'src/constants.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  CreateLibraryDto,
  FOLDER_ESTIMATE_FOLDERS,
  FolderAlbumSuggestionDto,
  LibraryFolderBrowseDto,
  LibraryFolderBrowseResponseDto,
  LibraryFolderEstimateDto,
  LibraryFolderEstimateResponseDto,
  LibraryRemovalDto,
  LibraryRemovalReviewDto,
  LibraryResponseDto,
  LibrarySearchDto,
  LibraryStatsResponseDto,
  ManagedUploadsStatsResponseDto,
  UpdateLibraryDto,
  ValidateLibraryDto,
  ValidateLibraryResponseDto,
  mapLibrary,
} from 'src/dtos/library.dto.js';
import {
  AdminAuditAction,
  CronJob,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  QueueName,
  UserStatus,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { FolderAlbumService } from 'src/services/folder-album.service.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { resolveFolderAlbumOptions } from 'src/utils/folder-albums.js';
import {
  DEFAULT_LIBRARY_EXCLUSION_PATTERNS,
  type ImportPathNeighbour,
  checkImportPathOnDisk,
  checkImportPaths,
  invalidExclusionPatterns,
  isBrowsableFolder,
  isSameOrInside,
  normalizeImportPath,
  resolvesIntoMediaStorage,
} from 'src/utils/library-paths.js';
import { libraryAssetFromFile, libraryPathsFingerprint } from 'src/utils/library-scan.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { batched, findOrFail, handlePromiseError } from 'src/utils/misc.js';
import { tryPromise } from 'src/utils/promise.js';
import { ScheduleLock } from 'src/utils/schedule-lock.js';
import { previewIsRead } from 'src/utils/thumbnail-mode.js';

const MAX_BROWSED_FOLDERS = 500;
const ESTIMATE_FILE_CAP = 50_000;
const ESTIMATE_TIME_BUDGET_MS = 8000;
const WATCH_WRITE_STABILITY_MS = 5000;
const WATCH_WRITE_POLL_MS = 1000;
const REMOVAL_TOKEN_LENGTH = 48;
/** FL-2034: unviewed previews in on-demand libraries with eviction enabled are removed after this many days. */
export const PREVIEW_EVICTION_DAYS = 90;
const PREVIEW_EVICTION_BATCH_SIZE = 200;
const PREVIEW_EVICTION_BATCH_PAUSE_MS = 50;

const buildLibraryAuditEntry = (
  auth: AuthDto | undefined,
  library: { id: string; name: string; ownerId: string },
  action: AdminAuditAction,
  detail: string | null = null,
) => ({
  userId: library.ownerId,
  actorId: auth?.user.id ?? null,
  libraryId: library.id,
  action,
  subject: library.name,
  detail,
});

const assertAbsolutePathWithoutTraversal = (rawInput: string): string => {
  if (!path.isAbsolute(rawInput) || rawInput.split('/').includes('..')) {
    throw new BadRequestException('Choose a whole path, starting with a slash, with no .. in it');
  }
  return normalizeImportPath(rawInput);
};

const computeRemovalToken = (
  library: { id: string; updatedAt: Date; importPaths: string[]; exclusionPatterns: string[] },
  counts: LibraryRemovalCounts,
): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        id: library.id,
        updatedAt: new Date(library.updatedAt).toISOString(),
        folders: libraryPathsFingerprint(library),
        counts,
      }),
    )
    .digest('hex')
    .slice(0, REMOVAL_TOKEN_LENGTH);

const isMissingPathError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  return code === 'ENOENT' || code === 'ENOTDIR';
};

@Injectable()
export class LibraryService extends BaseService {
  private watchingEnabled = false;
  private isConfigured = false;
  private scanCronRegistered = false;
  private watchLock?: ScheduleLock<SystemConfig>;
  private activeWatchers = new Map<string, () => Promise<void>>();
  private pendingWatchTokens = new Map<string, symbol>();

  private get folderAlbumService(): FolderAlbumService {
    return BaseService.create(FolderAlbumService, this);
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit(event: ArgOf<'ConfigInit'>): Promise<void> {
    const config = event.newConfig;
    this.isConfigured = true;
    this.scanCronRegistered = false;

    await this.watchLock?.stop();
    this.watchLock = undefined;

    if (!config.library.watch.enabled) {
      this.syncLibraryScanCron(config.library.scan.cronExpression);
      return;
    }

    const lock = this.buildWatchScheduleLock();
    this.watchLock = lock;
    await lock.start(config);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate(event: ArgOf<'ConfigUpdate'>): Promise<void> {
    if (!this.isConfigured) {
      return;
    }

    const config = event.newConfig;
    const libraryCfg = config.library;
    if (this.scanCronRegistered) {
      this.cronRepository.update({
        name: CronJob.LibraryScan,
        expression: libraryCfg.scan.cronExpression,
        start: false,
      });
    }

    if (!this.watchLock) {
      if (libraryCfg.watch.enabled) {
        const lock = this.buildWatchScheduleLock();
        this.watchLock = lock;
        await lock.start(config);
      }
      return;
    }

    if (!this.watchLock.update(config)) {
      return;
    }

    const watchToggled = libraryCfg.watch.enabled !== this.watchingEnabled;
    if (this.watchLock.held && !this.watchLock.leaving && watchToggled) {
      this.watchingEnabled = libraryCfg.watch.enabled;
      if (this.watchingEnabled) {
        await this.watchAll();
      } else {
        await this.stopAllWatchers();
      }
    }
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown(): Promise<void> {
    this.watchingEnabled = false;
    await Promise.all([this.watchLock?.stop(), this.stopAllWatchers()]);
  }

  @OnEvent({ name: 'LibraryWatchUpdate', server: true, workers: [FrameleafWorker.Microservices] })
  async onWatchUpdate(event: ArgOf<'LibraryWatchUpdate'>): Promise<void> {
    if (!this.watchingEnabled) {
      return;
    }

    const library = await this.libraryRepository.get(event.id);
    if (!library) {
      await this.unwatch(event.id);
      return;
    }

    await this.startWatcher(event.id);
  }

  async unwatch(id: string): Promise<void> {
    this.pendingWatchTokens.delete(id);
    await this.stopWatcher(id);
  }

  async watchAll(): Promise<boolean | void> {
    if (!this.watchLock?.held) {
      return false;
    }

    const libraries = await this.libraryRepository.getAll(false);
    for (const library of libraries) {
      await this.startWatcher(library.id);
    }
  }

  async getStatistics(id: string): Promise<LibraryStatsResponseDto> {
    const stats = await this.libraryRepository.getStatistics(id);
    if (!stats) {
      throw new BadRequestException(`Library ${id} not found`);
    }
    return stats;
  }

  async get(id: string): Promise<LibraryResponseDto> {
    const library = await this.requireLibrary(id);
    const assetCounts = await this.libraryRepository.getAssetCounts([library.id]);
    return mapLibrary({ ...library, assetCount: assetCounts.get(library.id) ?? 0 });
  }

  async getAll(dto: LibrarySearchDto = {}): Promise<LibraryResponseDto[]> {
    const libraries = await this.libraryRepository.getAll(dto.withDeleted ?? false);
    const assetCounts = await this.libraryRepository.getAssetCounts(libraries.map((lib) => lib.id));
    return libraries.map((lib) => mapLibrary({ ...lib, assetCount: assetCounts.get(lib.id) ?? 0 }));
  }

  @OnJob({ name: JobName.LibraryDeleteCheck, queue: QueueName.Library })
  async handleQueueCleanup(): Promise<JobStatus> {
    this.logger.log('Checking for any libraries pending deletion...');
    const markedForDeletion = await this.libraryRepository.getAllDeleted();

    if (markedForDeletion.length > 0) {
      const noun = markedForDeletion.length === 1 ? 'library' : 'libraries';
      this.logger.log(`Found ${markedForDeletion.length} ${noun} pending deletion, cleaning up...`);
      await this.jobRepository.queueAll(
        markedForDeletion.map((lib) => ({ name: JobName.LibraryDelete, data: { id: lib.id } })),
      );
    }

    return JobStatus.Success;
  }

  /**
   * FL-2034: paced nightly sweep that removes unedited thumbnail, preview and thumbhash for assets in on-demand
   * libraries with `evictUnusedPreviews` enabled that have not been viewed for 90 days. Never touches uploaded
   * assets or ahead-mode libraries.
   */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyDatabaseCleanup(): Promise<void> {
    await this.evictUnusedPreviews();
  }

  async evictUnusedPreviews(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    const onlyOther = previewIsRead(config.machineLearning);
    const cutoff = new Date(Date.now() - PREVIEW_EVICTION_DAYS * 86_400_000);

    let totalAssets = 0;
    let totalFiles = 0;

    while (true) {
      const signal = executionSignal();
      signal?.throwIfAborted();

      const staleIds = await this.assetRepository.findStaleOnDemandPreviews({
        cutoff,
        limit: PREVIEW_EVICTION_BATCH_SIZE,
        onlyOther,
      });
      if (staleIds.length === 0) {
        break;
      }

      const deletedPaths = await this.assetRepository.evictOnDemandPreviews(staleIds);
      if (deletedPaths.length > 0) {
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: deletedPaths } });
      }

      totalAssets += staleIds.length;
      totalFiles += deletedPaths.length;

      if (staleIds.length < PREVIEW_EVICTION_BATCH_SIZE || deletedPaths.length === 0) {
        break;
      }

      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, PREVIEW_EVICTION_BATCH_PAUSE_MS);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal!.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    if (totalFiles > 0) {
      this.logger.log(`Evicted ${totalFiles} unused preview file(s) across ${totalAssets} on-demand asset(s)`);
    }
  }

  async create(dto: CreateLibraryDto, auth?: AuthDto): Promise<LibraryResponseDto> {
    const owner = await this.userRepository.get(dto.ownerId, { withDeleted: true });
    if (!owner || owner.deletedAt || owner.status !== UserStatus.Active) {
      throw new BadRequestException('Choose an active account to own the library');
    }

    const requestedPaths = dto.importPaths ?? [];
    await this.assertImportPathsValid(requestedPaths);
    const normalizedPaths = requestedPaths.map((importPath) => normalizeImportPath(importPath));

    const exclusions = dto.exclusionPatterns ?? [...DEFAULT_LIBRARY_EXCLUSION_PATTERNS];
    this.assertExclusionPatternsValid(exclusions);

    const created = await this.libraryRepository.create({
      ownerId: dto.ownerId,
      readOnly: dto.readOnly ?? false,
      name: dto.name ?? 'New External Library',
      importPaths: normalizedPaths,
      exclusionPatterns: exclusions,
      folderAlbums: dto.folderAlbums ?? false,
      folderAlbumOptions: dto.folderAlbumOptions ?? null,
      thumbnailMode: dto.thumbnailMode,
      evictUnusedPreviews: dto.evictUnusedPreviews ?? false,
    });

    await this.recordAdminEvents([buildLibraryAuditEntry(auth, created, AdminAuditAction.LibraryCreated)]);
    if (normalizedPaths.length > 0) {
      await this.broadcastWatchRefresh(created.id);
    }

    return mapLibrary(created);
  }

  async browseFolders(dto: LibraryFolderBrowseDto): Promise<LibraryFolderBrowseResponseDto> {
    const rawPath = dto.path?.trim() || '/';
    const resolvedPath = assertAbsolutePathWithoutTraversal(rawPath);
    const parentPath = resolvedPath === '/' ? null : path.posix.dirname(resolvedPath);

    let readable = true;
    let nothingConnected = false;
    let childFolders: Array<{ name: string; path: string }> = [];

    try {
      const dirents = await this.storageRepository.readdirWithTypes(resolvedPath);
      nothingConnected = dirents.length === 0 && (await this.sharesRootDevice(resolvedPath));
      childFolders = dirents
        .filter((entry) => entry.isDirectory() && isBrowsableFolder(entry.name))
        .map((entry) => ({ name: entry.name, path: path.posix.join(resolvedPath, entry.name) }))
        .toSorted((left, right) => left.name.localeCompare(right.name));
    } catch {
      readable = false;
    }

    return {
      path: resolvedPath,
      parent: parentPath,
      folders: childFolders.slice(0, MAX_BROWSED_FOLDERS),
      truncated: childFolders.length > MAX_BROWSED_FOLDERS,
      readable,
      nothingConnected,
      defaultExclusionPatterns: [...DEFAULT_LIBRARY_EXCLUSION_PATTERNS],
    };
  }

  async estimateFolder(dto: LibraryFolderEstimateDto): Promise<LibraryFolderEstimateResponseDto> {
    const targetFolder = assertAbsolutePathWithoutTraversal(dto.path.trim());
    const cutoffMs = Date.now() + ESTIMATE_TIME_BUDGET_MS;

    let totalFiles = 0;
    let totalBytes = 0;
    let complete = true;
    const countedByDir = new Map<string, number>();
    const skippedByDir = new Map<string, number>();

    const recordDirectoryCount = (bucket: Map<string, number>, filePath: string) => {
      const dir = path.posix.dirname(filePath);
      const alreadyTracked = countedByDir.has(dir) || skippedByDir.has(dir);
      if (alreadyTracked || countedByDir.size + skippedByDir.size < FOLDER_ESTIMATE_FOLDERS) {
        bucket.set(dir, (bucket.get(dir) ?? 0) + 1);
      }
    };

    try {
      const stream = this.storageRepository.walkLibrary({
        pathsToCrawl: [targetFolder],
        includeHidden: false,
        exclusionPatterns: dto.exclusionPatterns,
        take: 500,
        onSkipped: (skippedPath) => recordDirectoryCount(skippedByDir, skippedPath),
      });

      for await (const fileBatch of stream) {
        for (const filePath of fileBatch) {
          totalFiles++;
          recordDirectoryCount(countedByDir, filePath);
          totalBytes += await this.storageRepository
            .stat(filePath)
            .then((info) => info.size)
            .catch(() => 0);
        }

        if (totalFiles >= ESTIMATE_FILE_CAP || Date.now() > cutoffMs) {
          complete = false;
          break;
        }
      }
    } catch (error) {
      return {
        readable: false,
        found: !isMissingPathError(error),
        count: 0,
        bytes: 0,
        complete: true,
        folders: [],
      };
    }

    const trackedDirs = [...new Set([...countedByDir.keys(), ...skippedByDir.keys()])];
    return {
      readable: true,
      found: true,
      count: totalFiles,
      bytes: totalBytes,
      complete,
      folders: trackedDirs.map((dirPath) => ({
        path: dirPath,
        count: countedByDir.get(dirPath) ?? 0,
        skipped: skippedByDir.get(dirPath) ?? 0,
      })),
    };
  }

  getFolderAlbumSuggestions(auth: AuthDto): Promise<FolderAlbumSuggestionDto[]> {
    return this.folderAlbumService.getSuggestions(auth.user.id);
  }

  getManagedUploads(): Promise<ManagedUploadsStatsResponseDto[]> {
    return this.libraryRepository.getManagedUploadStatistics();
  }

  @OnJob({ name: JobName.LibrarySyncFiles, queue: QueueName.Library })
  async handleSyncFiles(job: JobOf<JobName.LibrarySyncFiles>): Promise<JobStatus> {
    const library = await this.libraryRepository.get(job.libraryId);
    if (!library) {
      this.logger.debug(`Library ${job.libraryId} not found, skipping file import`);
      return JobStatus.Skipped;
    }
    if (library.deletedAt) {
      this.logger.debug(`Library ${job.libraryId} is deleted, won't import assets into it`);
      return JobStatus.Skipped;
    }

    const owner = await this.userRepository.get(library.ownerId, { withDeleted: true });
    if (!owner || owner.deletedAt || owner.status !== UserStatus.Active) {
      this.logger.debug(`Library ${job.libraryId} belongs to a deleted account, won't import assets into it`);
      return JobStatus.Skipped;
    }
    if (owner.uploadsPaused) {
      this.logger.debug(`Library ${job.libraryId}: new uploads are paused for its owner, won't import assets`);
      return JobStatus.Skipped;
    }

    const pendingInserts: Insertable<AssetTable>[] = [];
    await Promise.all(
      job.paths.map(async (rawPath) => {
        const normalizedPath = path.normalize(rawPath);
        try {
          if (await resolvesIntoMediaStorage(this.storageRepository, normalizedPath)) {
            this.logger.warn(
              `Skipping ${normalizedPath} for library ${job.libraryId}: it links into the media storage`,
            );
            return;
          }
          const stats = await this.storageRepository.stat(normalizedPath);
          pendingInserts.push(
            libraryAssetFromFile(
              { path: normalizedPath, mtime: stats.mtime },
              { ownerId: library.ownerId, libraryId: job.libraryId },
              (input) => this.cryptoRepository.hashSha1(input),
              mimeTypes.isVideo(normalizedPath),
            ),
          );
        } catch (error) {
          this.logger.error(`Error processing ${normalizedPath} for library ${job.libraryId}: ${error}`);
        }
      }),
    );

    const createdIds = await this.assetRepository.createAll(pendingInserts);

    const progressLabel =
      job.progressCounter && job.totalAssets
        ? `(${job.progressCounter} of ${job.totalAssets})`
        : `(${job.progressCounter} done so far)`;
    this.logger.log(`Imported ${createdIds.length} ${progressLabel} file(s) into library ${job.libraryId}`);

    await Promise.all(
      createdIds.map((assetId) =>
        this.eventRepository.emit('AssetCreate', { asset: { id: assetId, ownerId: library.ownerId } }),
      ),
    );
    await this.queuePostSyncJobs(createdIds);

    return JobStatus.Success;
  }

  async validate(id: string, dto: ValidateLibraryDto): Promise<ValidateLibraryResponseDto> {
    const neighbours = await this.loadNeighbourLibraries(id);
    const importPaths = await checkImportPaths(this.storageRepository, dto.importPaths ?? [], { neighbours });
    return { importPaths };
  }

  async update(id: string, dto: UpdateLibraryDto, auth?: AuthDto): Promise<LibraryResponseDto> {
    const current = await this.requireLibrary(id);

    if (dto.importPaths) {
      await this.assertImportPathsValid(dto.importPaths, id);
    }

    const patch: Updateable<LibraryTable> = {
      name: dto.name,
      importPaths: dto.importPaths?.map((importPath) => normalizeImportPath(importPath)),
      exclusionPatterns: dto.exclusionPatterns,
      folderAlbums: dto.folderAlbums,
      folderAlbumOptions: dto.folderAlbumOptions,
      thumbnailMode: dto.thumbnailMode,
      evictUnusedPreviews: dto.evictUnusedPreviews,
    };

    if (patch.exclusionPatterns) {
      this.assertExclusionPatternsValid(patch.exclusionPatterns);
    }

    const folderAlbumRulesChanged =
      Boolean(dto.folderAlbumOptions) &&
      !isDeepStrictEqual(
        resolveFolderAlbumOptions(dto.folderAlbumOptions),
        resolveFolderAlbumOptions(current.folderAlbumOptions),
      );

    if (
      folderAlbumRulesChanged &&
      current.folderAlbums &&
      dto.folderAlbums !== false &&
      dto.folderAlbumExisting === 'newOnly'
    ) {
      await this.folderAlbumService.keepExisting(id);
    }

    const updated = await this.libraryRepository.update(id, patch);
    await this.recordAdminEvents([buildLibraryAuditEntry(auth, updated, AdminAuditAction.LibraryUpdated)]);

    if (dto.folderAlbums === true && !current.folderAlbums) {
      await this.folderAlbumService.queueSync(id);
    } else if (dto.folderAlbums === false && current.folderAlbums) {
      await this.folderAlbumService.removeAll(id, { removeAlbums: dto.removeFolderAlbums === true });
    } else if (updated.folderAlbums && folderAlbumRulesChanged) {
      await this.folderAlbumService.applyToExisting(id, dto.folderAlbumExisting ?? 'match');
    }

    const pathsUpdated =
      libraryPathsFingerprint(current) !==
      libraryPathsFingerprint(updated as { importPaths: string[]; exclusionPatterns: string[] });
    if (pathsUpdated) {
      await this.eventRepository.emit('LibraryScanStop', { libraryId: id, reason: 'paths_changed' });
      await this.broadcastWatchRefresh(id);
    }

    const counts = await this.libraryRepository.getAssetCounts([updated.id]);
    return mapLibrary({ ...updated, assetCount: counts.get(updated.id) ?? 0 });
  }

  async getRemovalReview(id: string): Promise<LibraryRemovalReviewDto> {
    const library = await this.requireLibrary(id);
    const counts = await this.libraryRepository.getRemovalCounts(id);
    return {
      libraryId: library.id,
      name: library.name,
      ownerId: library.ownerId,
      photos: counts.photos,
      videos: counts.videos,
      total: counts.photos + counts.videos,
      usage: counts.usage,
      offline: counts.offline,
      albums: counts.albums,
      sharedLinks: counts.sharedLinks,
      faces: counts.faces,
      scanActive: false,
      originalsKept: true,
      reviewToken: computeRemovalToken(library, counts),
    };
  }

  async remove(auth: AuthDto, id: string, dto: LibraryRemovalDto): Promise<void> {
    const library = await this.requireLibrary(id);
    if (dto.confirmName !== library.name) {
      throw new BadRequestException('Type the library name to confirm');
    }

    const counts = await this.libraryRepository.getRemovalCounts(id);
    if (dto.reviewToken !== computeRemovalToken(library, counts)) {
      throw new ConflictException('The library changed after it was reviewed. Review the removal again.');
    }

    await this.delete(id, auth, counts.photos + counts.videos);
  }

  async delete(id: string, auth?: AuthDto, itemCount?: number): Promise<void> {
    const library = await this.requireLibrary(id);

    await this.libraryRepository.softDelete(id);
    await this.eventRepository.emit('LibraryScanStop', { libraryId: id, reason: 'library_removed' });
    await this.broadcastWatchRefresh(id);
    await this.jobRepository.queue({ name: JobName.LibraryDelete, data: { id } });

    let totalItems = itemCount;
    if (totalItems === undefined) {
      const counts = await this.libraryRepository.getRemovalCounts(id);
      totalItems = counts.photos + counts.videos;
    }

    await this.recordAdminEvents([
      buildLibraryAuditEntry(auth, library, AdminAuditAction.LibraryDeleted, String(totalItems)),
    ]);
  }

  @OnJob({ name: JobName.LibraryDelete, queue: QueueName.Library })
  async handleDeleteLibrary(job: JobOf<JobName.LibraryDelete>): Promise<JobStatus> {
    const libraryId = job.id;
    await this.assetRepository.updateByLibraryId(libraryId, { deletedAt: new Date() });

    this.logger.debug(`Will delete all assets in library ${libraryId}`);
    for await (const chunk of batched(this.libraryRepository.streamAssetIds(libraryId), JOBS_LIBRARY_PAGINATION_SIZE)) {
      this.logger.debug(`Queueing deletion of ${chunk.length} asset(s) in library ${libraryId}`);
      await this.jobRepository.cancelAssetJobs(chunk.map((item) => item.id));
      await this.jobRepository.queueAll(
        chunk.map((item) => ({ name: JobName.AssetDelete, data: { id: item.id, deleteOnDisk: false } })),
      );
    }

    if (await this.libraryRepository.deleteIfRemovedAndEmpty(libraryId)) {
      this.logger.log(`Deleted library ${libraryId}`);
    }

    return JobStatus.Success;
  }

  async queuePostSyncJobs(assetIds: string[]): Promise<void> {
    this.logger.debug(`Queuing sidecar discovery for ${assetIds.length} asset(s)`);
    await this.jobRepository.queueAll(
      assetIds.map((assetId) => ({
        name: JobName.SidecarCheck,
        data: { id: assetId, source: 'upload' },
      })),
    );
  }

  @OnJob({ name: JobName.LibraryRemoveAsset, queue: QueueName.Library })
  async handleAssetRemoval(job: JobOf<JobName.LibraryRemoveAsset>): Promise<JobStatus> {
    const library = await this.libraryRepository.get(job.libraryId);
    if (!library) {
      return JobStatus.Skipped;
    }

    const importRoots = library.importPaths.map((importPath) => normalizeImportPath(importPath));
    const newlyOfflineIds: string[] = [];
    const alreadyTrashedOfflineIds: string[] = [];
    const nonEmptyRootCache = new Map<string, boolean>();

    for (const candidatePath of job.paths) {
      const owningRoot = importRoots.find((root) => isSameOrInside(candidatePath, root));
      if (!owningRoot || !(await checkImportPathOnDisk(this.storageRepository, owningRoot)).isValid) {
        this.logger.warn(
          `Ignoring removal of ${candidatePath} in library ${library.id}: its import folder is unavailable`,
        );
        continue;
      }

      if (!nonEmptyRootCache.has(owningRoot)) {
        nonEmptyRootCache.set(owningRoot, await this.rootContainsAnyFile(owningRoot));
      }
      if (!nonEmptyRootCache.get(owningRoot)) {
        this.logger.warn(`Ignoring removal of ${candidatePath} in library ${library.id}: its import folder is empty`);
        continue;
      }

      const fileGone = await this.storageRepository
        .stat(candidatePath)
        .then(() => false)
        .catch((error: unknown) => isMissingPathError(error));
      if (!fileGone) {
        continue;
      }

      const asset = await this.assetRepository.getByLibraryIdAndOriginalPath(library.id, candidatePath);
      if (!asset || asset.isOffline) {
        continue;
      }

      if (asset.deletedAt) {
        alreadyTrashedOfflineIds.push(asset.id);
      } else {
        newlyOfflineIds.push(asset.id);
      }
    }

    if (newlyOfflineIds.length > 0) {
      await this.assetRepository.updateAll(newlyOfflineIds, { isOffline: true, deletedAt: new Date() });
    }
    if (alreadyTrashedOfflineIds.length > 0) {
      await this.assetRepository.updateAll(alreadyTrashedOfflineIds, { isOffline: true });
    }

    return JobStatus.Success;
  }

  private syncLibraryScanCron(expression: string, schedule?: ScheduleLock<SystemConfig>): void {
    if (this.scanCronRegistered) {
      this.cronRepository.update({
        name: CronJob.LibraryScan,
        expression,
        start: false,
      });
      return;
    }

    this.scanCronRegistered = true;
    this.cronRepository.create({
      name: CronJob.LibraryScan,
      expression,
      onTick: () =>
        schedule
          ? schedule.tick(() => this.jobRepository.queue({ name: JobName.LibraryScanQueueAll }))
          : handlePromiseError(this.jobRepository.queue({ name: JobName.LibraryScanQueueAll }), this.logger),
      start: false,
    });
  }

  private buildWatchScheduleLock(): ScheduleLock<SystemConfig> {
    const lock = new ScheduleLock<SystemConfig>({
      database: this.databaseRepository,
      logger: this.logger,
      lock: DatabaseLock.Library,
      setUp: ({ library: { scan } }) => {
        this.syncLibraryScanCron(scan.cronExpression, lock);
      },
      taken: async ({ library: { watch } }) => {
        this.watchingEnabled = watch.enabled;
        if (this.watchingEnabled) {
          await this.watchAll();
        }
      },
      lost: async () => {
        this.watchingEnabled = false;
        await this.stopAllWatchers();
      },
    });
    return lock;
  }

  private async startWatcher(id: string): Promise<boolean> {
    if (!this.watchingEnabled) {
      return false;
    }

    const token = Symbol();
    this.pendingWatchTokens.set(id, token);

    const library = await this.requireLibrary(id);
    if (!this.watchingEnabled || this.pendingWatchTokens.get(id) !== token) {
      return false;
    }

    await this.stopWatcher(id);
    if (!this.watchingEnabled || this.pendingWatchTokens.get(id) !== token || library.importPaths.length === 0) {
      return false;
    }

    this.logger.log(`Starting to watch library ${library.id} with import path(s) ${library.importPaths}`);

    const extensionGlob = `**/*{${mimeTypes.getSupportedFileExtensions().join(',')}}`;
    const isSupportedFile = picomatch(extensionGlob, {
      nocase: true,
      ignore: library.exclusionPatterns,
    });

    const readySignal = Promise.withResolvers<void>();
    let running = true;

    const handleFileEvent = async (kind: 'add' | 'change', filePath: string) => {
      if (!running || !this.watchingEnabled) {
        return;
      }
      if (!isSupportedFile(filePath)) {
        this.logger.verbose(`Ignoring file ${kind} event for ${filePath} in library ${library.id}`);
        return;
      }
      this.logger.debug(`File ${kind} event received for ${filePath} in library ${library.id}`);
      await this.jobRepository.queue({
        name: JobName.LibrarySyncFiles,
        data: { libraryId: library.id, paths: [filePath] },
      });
    };

    const handleUnlinkEvent = async (filePath: string) => {
      if (!running || !this.watchingEnabled) {
        return;
      }
      this.logger.debug(`File unlink event received for ${filePath} in library ${library.id}`);
      await this.jobRepository.queue({
        name: JobName.LibraryRemoveAsset,
        data: { libraryId: library.id, paths: [filePath] },
      });
    };

    const stopHandle = this.storageRepository.watch(
      library.importPaths,
      {
        usePolling: false,
        ignoreInitial: true,
        awaitWriteFinish: {
          stabilityThreshold: WATCH_WRITE_STABILITY_MS,
          pollInterval: WATCH_WRITE_POLL_MS,
        },
      },
      {
        onReady: () => readySignal.resolve(),
        onAdd: (filePath) => handlePromiseError(handleFileEvent('add', filePath), this.logger),
        onChange: (filePath) => handlePromiseError(handleFileEvent('change', filePath), this.logger),
        onUnlink: (filePath) => handlePromiseError(handleUnlinkEvent(filePath), this.logger),
        onError: (err) => {
          this.logger.error(`Library watcher for library ${library.id} encountered error: ${err}`);
          readySignal.reject(err);
        },
      },
    );

    let shutdownPromise: Promise<void> | undefined;
    const teardown = () => {
      running = false;
      readySignal.resolve();
      shutdownPromise ??= tryPromise(stopHandle).catch((error: unknown) => {
        shutdownPromise = undefined;
        throw error;
      });
      return shutdownPromise;
    };

    this.activeWatchers.set(id, teardown);
    try {
      await readySignal.promise;
      return running && this.pendingWatchTokens.get(id) === token;
    } catch (error) {
      try {
        await teardown();
        if (this.activeWatchers.get(id) === teardown) {
          this.activeWatchers.delete(id);
        }
      } catch (error_) {
        this.logger.error(`Unable to close library watcher ${id}: ${error_}`);
      }
      throw error;
    }
  }

  private async stopWatcher(id: string): Promise<void> {
    const teardown = this.activeWatchers.get(id);
    if (!teardown) {
      return;
    }
    await teardown();
    if (this.activeWatchers.get(id) === teardown) {
      this.activeWatchers.delete(id);
    }
  }

  private async stopAllWatchers(): Promise<void> {
    const trackedIds = [...new Set([...this.activeWatchers.keys(), ...this.pendingWatchTokens.keys()])];
    const outcomes = await Promise.allSettled(trackedIds.map((id) => this.unwatch(id)));
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        throw outcome.reason;
      }
    }
  }

  private async sharesRootDevice(folderPath: string): Promise<boolean> {
    try {
      const [targetStat, rootStat] = await Promise.all([
        this.storageRepository.stat(folderPath),
        this.storageRepository.stat('/'),
      ]);
      return targetStat.dev === rootStat.dev;
    } catch {
      return false;
    }
  }

  private async loadNeighbourLibraries(excludeId: string | undefined): Promise<ImportPathNeighbour[]> {
    const all = await this.libraryRepository.getAll(false);
    return all.filter((lib) => lib.id !== excludeId).map(({ id, name, importPaths }) => ({ id, name, importPaths }));
  }

  private async assertImportPathsValid(importPaths: string[], excludeId?: string): Promise<void> {
    const neighbours = await this.loadNeighbourLibraries(excludeId);
    const validations = await checkImportPaths(this.storageRepository, importPaths, { neighbours });
    for (const result of validations) {
      if (!result.isValid) {
        throw new BadRequestException(`Invalid import path: ${result.message}`);
      }
    }
  }

  private assertExclusionPatternsValid(patterns: string[]): void {
    const badPatterns = invalidExclusionPatterns(patterns);
    if (badPatterns.length > 0) {
      throw new BadRequestException(`Invalid exclusion pattern: ${badPatterns[0]}`);
    }
  }

  private async broadcastWatchRefresh(id: string): Promise<void> {
    this.websocketRepository.serverSend('LibraryWatchUpdate', { id });
    await this.onWatchUpdate({ id });
  }

  private async rootContainsAnyFile(rootPath: string): Promise<boolean> {
    for await (const batch of this.storageRepository.walkLibrary({
      pathsToCrawl: [rootPath],
      includeHidden: false,
      exclusionPatterns: [],
      take: 1,
    })) {
      if (batch.length > 0) {
        return true;
      }
    }
    return false;
  }

  private requireLibrary(id: string) {
    return findOrFail(() => this.libraryRepository.get(id), 'Library');
  }
}
