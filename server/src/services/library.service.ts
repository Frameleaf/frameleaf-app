import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Insertable, Updateable } from 'kysely';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import picomatch from 'picomatch';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { LibraryRemovalCounts } from 'src/repositories/library.repository.js';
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
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';
import { BaseService } from 'src/services/base.service.js';
import { FolderAlbumService } from 'src/services/folder-album.service.js';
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

/**
 * One entry for the administrator audit trail about a library (FL-76), listed in its owner's
 * account history. `auth` is absent when a library changes without an administrator's request.
 */
/** FL-365: how many folders one browse lists at most. */
const BROWSE_FOLDER_LIMIT = 500;
/** FL-539: a folder estimate stops after this many files or this long, and says it is incomplete. */
const FOLDER_ESTIMATE_LIMIT = 50_000;
const FOLDER_ESTIMATE_MS = 8000;

const libraryEvent = (
  auth: AuthDto | undefined,
  library: { id: string; name: string; ownerId: string },
  action: AdminAuditAction,
) => ({
  userId: library.ownerId,
  actorId: auth?.user.id ?? null,
  libraryId: library.id,
  action,
  subject: library.name,
  detail: null,
});

@Injectable()
export class LibraryService extends BaseService {
  private watchLibraries = false;
  private initialized = false;
  private cronCreated = false;
  private schedule?: ScheduleLock<SystemConfig>;
  private watchers = new Map<string, () => Promise<void>>();
  private watchRequests = new Map<string, symbol>();

  private get folderAlbums() {
    return BaseService.create(FolderAlbumService, this);
  }

  private ensureLibraryScanCron(expression: string, schedule?: ScheduleLock<SystemConfig>) {
    if (this.cronCreated) {
      this.cronRepository.update({
        name: CronJob.LibraryScan,
        expression,
        start: false,
      });
      return;
    }
    this.cronCreated = true;
    this.cronRepository.create({
      name: CronJob.LibraryScan,
      expression,
      onTick: () =>
        schedule
          ? schedule.tick(() => this.jobRepository.queue({ name: JobName.LibraryScanQueueAll }))
          : handlePromiseError(this.jobRepository.queue({ name: JobName.LibraryScanQueueAll }), this.logger),
      // FL-363: added folders are checked by the overnight schedule (`OvernightService`), so this
      // timer no longer starts; `scan.enabled` decides whether the overnight step runs.
      start: false,
    });
  }

  private createWatchSchedule(): ScheduleLock<SystemConfig> {
    const schedule = new ScheduleLock<SystemConfig>({
      database: this.databaseRepository,
      logger: this.logger,
      lock: DatabaseLock.Library,
      setUp: ({ library: { scan } }) => {
        this.ensureLibraryScanCron(scan.cronExpression, schedule);
      },
      taken: async ({ library: { watch } }) => {
        this.watchLibraries = watch.enabled;
        if (this.watchLibraries) {
          await this.watchAll();
        }
      },
      // another server watches the folders now
      lost: async () => {
        this.watchLibraries = false;
        await this.unwatchAll();
      },
    });
    return schedule;
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    this.initialized = true;
    this.cronCreated = false;
    await this.schedule?.stop();
    this.schedule = undefined;
    // Only acquire `DatabaseLock.Library` and run the 30s lock poll when folder watching is enabled;
    // the stopped `LibraryScan` cron needs no cross-worker advisory lock.
    if (!newConfig.library.watch.enabled) {
      this.ensureLibraryScanCron(newConfig.library.scan.cronExpression);
      return;
    }
    const schedule = this.createWatchSchedule();
    this.schedule = schedule;
    await schedule.start(newConfig);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    if (!this.initialized) {
      return;
    }
    const { library } = newConfig;
    if (this.cronCreated) {
      this.cronRepository.update({
        name: CronJob.LibraryScan,
        expression: library.scan.cronExpression,
        start: false,
      });
    }

    if (!this.schedule) {
      if (library.watch.enabled) {
        const schedule = this.createWatchSchedule();
        this.schedule = schedule;
        await schedule.start(newConfig);
      }
      return;
    }

    if (!this.schedule.update(newConfig)) {
      return;
    }

    // while the watchers of a lost lock are closing, `taken` starts the new ones once they have
    if (this.schedule.held && !this.schedule.leaving && library.watch.enabled !== this.watchLibraries) {
      // Watch configuration changed, update accordingly
      this.watchLibraries = library.watch.enabled;
      await (this.watchLibraries ? this.watchAll() : this.unwatchAll());
    }
  }

  private async watch(id: string): Promise<boolean> {
    if (!this.watchLibraries) {
      return false;
    }

    const request = Symbol();
    this.watchRequests.set(id, request);
    const library = await this.findOrFail(id);
    if (!this.watchLibraries || this.watchRequests.get(id) !== request) {
      return false;
    }

    await this.stopWatcher(id);
    if (!this.watchLibraries || this.watchRequests.get(id) !== request || library.importPaths.length === 0) {
      return false;
    }

    this.logger.log(`Starting to watch library ${library.id} with import path(s) ${library.importPaths}`);

    const matcher = picomatch(`**/*{${mimeTypes.getSupportedFileExtensions().join(',')}}`, {
      nocase: true,
      ignore: library.exclusionPatterns,
    });

    const ready = Promise.withResolvers<void>();
    let active = true;

    const handler = async (event: string, path: string) => {
      if (!active || !this.watchLibraries) {
        return;
      }
      if (matcher(path)) {
        this.logger.debug(`File ${event} event received for ${path} in library ${library.id}`);
        await this.jobRepository.queue({
          name: JobName.LibrarySyncFiles,
          data: { libraryId: library.id, paths: [path] },
        });
      } else {
        this.logger.verbose(`Ignoring file ${event} event for ${path} in library ${library.id}`);
      }
    };

    const deletionHandler = async (path: string) => {
      if (!active || !this.watchLibraries) {
        return;
      }
      this.logger.debug(`File unlink event received for ${path} in library ${library.id}`);
      await this.jobRepository.queue({
        name: JobName.LibraryRemoveAsset,
        data: { libraryId: library.id, paths: [path] },
      });
    };

    const stop = this.storageRepository.watch(
      library.importPaths,
      {
        usePolling: false,
        ignoreInitial: true,
        awaitWriteFinish: {
          stabilityThreshold: 5000,
          pollInterval: 1000,
        },
      },
      {
        onReady: () => ready.resolve(),
        onAdd: (path) => {
          return handlePromiseError(handler('add', path), this.logger);
        },
        onChange: (path) => {
          return handlePromiseError(handler('change', path), this.logger);
        },
        onUnlink: (path) => {
          return handlePromiseError(deletionHandler(path), this.logger);
        },
        onError: (error) => {
          this.logger.error(`Library watcher for library ${library.id} encountered error: ${error}`);
          ready.reject(error);
        },
      },
    );

    let closing: Promise<void> | undefined;
    const close = () => {
      active = false;
      ready.resolve();
      closing ??= tryPromise(stop).catch((error: unknown) => {
        closing = undefined;
        throw error;
      });
      return closing;
    };
    this.watchers.set(id, close);
    try {
      await ready.promise;
      return active && this.watchRequests.get(id) === request;
    } catch (error) {
      try {
        await close();
        if (this.watchers.get(id) === close) {
          this.watchers.delete(id);
        }
      } catch (closeError) {
        this.logger.error(`Unable to close library watcher ${id}: ${closeError}`);
      }
      throw error;
    }
  }

  private async stopWatcher(id: string) {
    const close = this.watchers.get(id);
    if (close) {
      await close();
      if (this.watchers.get(id) === close) {
        this.watchers.delete(id);
      }
    }
  }

  async unwatch(id: string) {
    this.watchRequests.delete(id);
    await this.stopWatcher(id);
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.watchLibraries = false;
    // together: a watcher still getting ready only ends when it is closed
    await Promise.all([this.schedule?.stop(), this.unwatchAll()]);
  }

  private async unwatchAll() {
    const ids = new Set([...this.watchers.keys(), ...this.watchRequests.keys()]);
    const results = await Promise.allSettled([...ids].map((id) => this.unwatch(id)));
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
  }

  async watchAll() {
    if (!this.schedule?.held) {
      return false;
    }

    const libraries = await this.libraryRepository.getAll(false);
    for (const library of libraries) {
      await this.watch(library.id);
    }
  }

  async getStatistics(id: string): Promise<LibraryStatsResponseDto> {
    const statistics = await this.libraryRepository.getStatistics(id);
    if (!statistics) {
      throw new BadRequestException(`Library ${id} not found`);
    }
    return statistics;
  }

  async get(id: string): Promise<LibraryResponseDto> {
    const library = await this.findOrFail(id);
    const counts = await this.libraryRepository.getAssetCounts([library.id]);
    return mapLibrary({ ...library, assetCount: counts.get(library.id) ?? 0 });
  }

  async getAll(dto: LibrarySearchDto = {}): Promise<LibraryResponseDto[]> {
    const libraries = await this.libraryRepository.getAll(dto.withDeleted ?? false);
    const counts = await this.libraryRepository.getAssetCounts(libraries.map((library) => library.id));
    return libraries.map((library) => mapLibrary({ ...library, assetCount: counts.get(library.id) ?? 0 }));
  }

  @OnJob({ name: JobName.LibraryDeleteCheck, queue: QueueName.Library })
  async handleQueueCleanup(): Promise<JobStatus> {
    this.logger.log('Checking for any libraries pending deletion...');
    const pendingDeletions = await this.libraryRepository.getAllDeleted();
    if (pendingDeletions.length > 0) {
      const libraryString = pendingDeletions.length === 1 ? 'library' : 'libraries';
      this.logger.log(`Found ${pendingDeletions.length} ${libraryString} pending deletion, cleaning up...`);

      await this.jobRepository.queueAll(
        pendingDeletions.map((libraryToDelete) => ({ name: JobName.LibraryDelete, data: { id: libraryToDelete.id } })),
      );
    }

    return JobStatus.Success;
  }

  async create(dto: CreateLibraryDto, auth?: AuthDto): Promise<LibraryResponseDto> {
    // FL-78: a library belongs to a live account, for good; its folders are checked before it exists
    const owner = await this.userRepository.get(dto.ownerId, { withDeleted: true });
    if (!owner || owner.deletedAt || owner.status !== UserStatus.Active) {
      throw new BadRequestException('Choose an active account to own the library');
    }

    await this.requireValidImportPaths(dto.importPaths ?? []);
    const importPaths = (dto.importPaths ?? []).map((importPath) => normalizeImportPath(importPath));

    const exclusionPatterns = dto.exclusionPatterns ?? [...DEFAULT_LIBRARY_EXCLUSION_PATTERNS];
    this.requireValidExclusionPatterns(exclusionPatterns);

    const library = await this.libraryRepository.create({
      ownerId: dto.ownerId,
      readOnly: dto.readOnly ?? false,
      name: dto.name ?? 'New External Library',
      importPaths,
      exclusionPatterns,
      folderAlbums: dto.folderAlbums ?? false,
      folderAlbumOptions: dto.folderAlbumOptions ?? null,
      thumbnailMode: dto.thumbnailMode,
    });
    await this.recordAdminEvents([libraryEvent(auth, library, AdminAuditAction.LibraryCreated)]);
    if (importPaths.length > 0) {
      await this.notifyWatchers(library.id);
    }
    return mapLibrary(library);
  }

  /**
   * FL-365: the folders this server can see under `path`, for an administrator choosing a folder of
   * photos to add. Only names are read; hidden, system and NAS folders are left out.
   */
  async browseFolders({ path: requested }: LibraryFolderBrowseDto): Promise<LibraryFolderBrowseResponseDto> {
    const raw = requested?.trim() || '/';
    const folder = normalizeImportPath(raw);
    if (!path.isAbsolute(raw) || raw.split('/').includes('..')) {
      throw new BadRequestException('Choose a whole path, starting with a slash, with no .. in it');
    }
    const parent = folder === '/' ? null : path.posix.dirname(folder);
    let readable = true;
    // FL-1495: nothing at all here, on the server's own disk: no folder has been connected here yet. A connected
    // folder is another disk mapped in, so an empty one of those is only empty.
    let nothingConnected = false;
    let folders: { name: string; path: string }[] = [];
    try {
      const entries = await this.storageRepository.readdirWithTypes(folder);
      nothingConnected = entries.length === 0 && (await this.isOnOwnDisk(folder));
      folders = entries
        .filter((entry) => entry.isDirectory() && isBrowsableFolder(entry.name))
        .map((entry) => ({ name: entry.name, path: path.posix.join(folder, entry.name) }))
        .toSorted((a, b) => a.name.localeCompare(b.name));
    } catch {
      readable = false;
    }
    return {
      path: folder,
      parent,
      folders: folders.slice(0, BROWSE_FOLDER_LIMIT),
      truncated: folders.length > BROWSE_FOLDER_LIMIT,
      readable,
      nothingConnected,
      defaultExclusionPatterns: [...DEFAULT_LIBRARY_EXCLUSION_PATTERNS],
    };
  }

  /** Whether `folder` is on the same disk as the top of the server's own files, so nothing is mapped in there. */
  private async isOnOwnDisk(folder: string): Promise<boolean> {
    try {
      const [here, top] = await Promise.all([this.storageRepository.stat(folder), this.storageRepository.stat('/')]);
      return here.dev === top.dev;
    } catch {
      return false;
    }
  }

  /**
   * FL-539: about how many photos and videos a folder holds, and how much they take, for "About N
   * photos and videos, X GB" on Add a folder. It walks the folder as a scan would (same skips), and
   * stops after a while on a very large or slow folder, saying the count is incomplete.
   */
  async estimateFolder({
    path: requested,
    exclusionPatterns,
  }: LibraryFolderEstimateDto): Promise<LibraryFolderEstimateResponseDto> {
    const raw = requested.trim();
    if (!path.isAbsolute(raw) || raw.split('/').includes('..')) {
      throw new BadRequestException('Choose a whole path, starting with a slash, with no .. in it');
    }
    const folder = normalizeImportPath(raw);
    const deadline = Date.now() + FOLDER_ESTIMATE_MS;
    let count = 0;
    let bytes = 0;
    let complete = true;
    const folders = new Map<string, number>();
    // FL-1837: photos the folder's skips leave out, by folder, so the folder albums preview can say why one is empty
    const skipped = new Map<string, number>();
    try {
      const batches = this.storageRepository.walkLibrary({
        pathsToCrawl: [folder],
        includeHidden: false,
        exclusionPatterns,
        take: 500,
        onSkipped: (file) => {
          const parent = path.posix.dirname(file);
          // one cap for both maps: the answer lists at most FOLDER_ESTIMATE_FOLDERS folders
          if (skipped.has(parent) || folders.has(parent) || folders.size + skipped.size < FOLDER_ESTIMATE_FOLDERS) {
            skipped.set(parent, (skipped.get(parent) ?? 0) + 1);
          }
        },
      });
      for await (const batch of batches) {
        for (const file of batch) {
          count++;
          const parent = path.posix.dirname(file);
          if (folders.has(parent) || skipped.has(parent) || folders.size + skipped.size < FOLDER_ESTIMATE_FOLDERS) {
            folders.set(parent, (folders.get(parent) ?? 0) + 1);
          }
          bytes += await this.storageRepository
            .stat(file)
            .then((stats) => stats.size)
            .catch(() => 0);
        }
        if (count >= FOLDER_ESTIMATE_LIMIT || Date.now() > deadline) {
          complete = false;
          break;
        }
      }
    } catch (error) {
      const found = !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
      return { readable: false, found, count: 0, bytes: 0, complete: true, folders: [] };
    }
    return {
      readable: true,
      found: true,
      count,
      bytes,
      complete,
      folders: [...new Set([...folders.keys(), ...skipped.keys()])].map((folderPath) => ({
        path: folderPath,
        count: folders.get(folderPath) ?? 0,
        skipped: skipped.get(folderPath) ?? 0,
      })),
    };
  }

  /** FL-1837: the signed-in user's libraries whose folder albums could be one album for each event folder. */
  getFolderAlbumSuggestions(auth: AuthDto): Promise<FolderAlbumSuggestionDto[]> {
    return this.folderAlbums.getSuggestions(auth.user.id);
  }

  /** Every account's managed uploads, for the Libraries list (FL-78). */
  getManagedUploads(): Promise<ManagedUploadsStatsResponseDto[]> {
    return this.libraryRepository.getManagedUploadStatistics();
  }

  @OnJob({ name: JobName.LibrarySyncFiles, queue: QueueName.Library })
  async handleSyncFiles(job: JobOf<JobName.LibrarySyncFiles>): Promise<JobStatus> {
    const library = await this.libraryRepository.get(job.libraryId);
    // We need to check if the library still exists as it could have been deleted after the scan was queued
    if (!library) {
      this.logger.debug(`Library ${job.libraryId} not found, skipping file import`);
      return JobStatus.Skipped;
    }
    if (library.deletedAt) {
      this.logger.debug(`Library ${job.libraryId} is deleted, won't import assets into it`);
      return JobStatus.Skipped;
    }
    // FL-78: never import into an account on its way out
    const owner = await this.userRepository.get(library.ownerId, { withDeleted: true });
    if (!owner || owner.deletedAt || owner.status !== UserStatus.Active) {
      this.logger.debug(`Library ${job.libraryId} belongs to a deleted account, won't import assets into it`);
      return JobStatus.Skipped;
    }
    // FL-538: nothing new is added while an administrator has paused the owner's uploads
    if (owner.uploadsPaused) {
      this.logger.debug(`Library ${job.libraryId}: new uploads are paused for its owner, won't import assets`);
      return JobStatus.Skipped;
    }

    const assetImports: Insertable<AssetTable>[] = [];
    await Promise.all(
      job.paths.map(async (filePath) => {
        const assetPath = path.normalize(filePath);
        try {
          if (await resolvesIntoMediaStorage(this.storageRepository, assetPath)) {
            this.logger.warn(`Skipping ${assetPath} for library ${job.libraryId}: it links into the media storage`);
            return;
          }
          const stat = await this.storageRepository.stat(assetPath);
          assetImports.push(
            libraryAssetFromFile(
              { path: assetPath, mtime: stat.mtime },
              { ownerId: library.ownerId, libraryId: job.libraryId },
              (value) => this.cryptoRepository.hashSha1(value),
              mimeTypes.isVideo(assetPath),
            ),
          );
        } catch (error) {
          this.logger.error(`Error processing ${assetPath} for library ${job.libraryId}: ${error}`);
        }
      }),
    );

    const assetIds = await this.assetRepository.createAll(assetImports);

    const progressMessage =
      job.progressCounter && job.totalAssets
        ? `(${job.progressCounter} of ${job.totalAssets})`
        : `(${job.progressCounter} done so far)`;

    this.logger.log(`Imported ${assetIds.length} ${progressMessage} file(s) into library ${job.libraryId}`);

    await Promise.all(
      assetIds.map((assetId) =>
        this.eventRepository.emit('AssetCreate', { asset: { id: assetId, ownerId: library.ownerId } }),
      ),
    );

    await this.queuePostSyncJobs(assetIds);

    return JobStatus.Success;
  }

  /**
   * Check import folders without saving them (FL-78): their form, where they are, clashes with each
   * other and with other libraries, and whether this server can read them right now. `id` names the
   * library being edited, whose own folders are not a clash; for a library not created yet any id
   * that names no library will do.
   */
  async validate(id: string, dto: ValidateLibraryDto): Promise<ValidateLibraryResponseDto> {
    const importPaths = await checkImportPaths(this.storageRepository, dto.importPaths ?? [], {
      neighbours: await this.getNeighbours(id),
    });
    return { importPaths };
  }

  async update(id: string, dto: UpdateLibraryDto, auth?: AuthDto): Promise<LibraryResponseDto> {
    const existing = await this.findOrFail(id);
    // The owner is fixed once a library exists: the update DTO has no owner, and none is ever read.
    if (dto.importPaths) {
      await this.requireValidImportPaths(dto.importPaths, id);
    }
    const update: Updateable<LibraryTable> = {
      name: dto.name,
      importPaths: dto.importPaths?.map((importPath) => normalizeImportPath(importPath)),
      exclusionPatterns: dto.exclusionPatterns,
      folderAlbums: dto.folderAlbums,
      folderAlbumOptions: dto.folderAlbumOptions,
      thumbnailMode: dto.thumbnailMode,
    };

    if (update.exclusionPatterns) {
      this.requireValidExclusionPatterns(update.exclusionPatterns);
    }

    const rulesChange =
      !!dto.folderAlbumOptions &&
      !isDeepStrictEqual(
        resolveFolderAlbumOptions(dto.folderAlbumOptions),
        resolveFolderAlbumOptions(existing.folderAlbumOptions),
      );
    if (rulesChange && existing.folderAlbums && dto.folderAlbums !== false && dto.folderAlbumExisting === 'newOnly') {
      // kept before the new rules are saved: a sync already waiting must not read them first and remove the albums
      await this.folderAlbums.keepExisting(id);
    }

    const library = await this.libraryRepository.update(id, update);
    await this.recordAdminEvents([libraryEvent(auth, library, AdminAuditAction.LibraryUpdated)]);

    // FL-838: folder albums. Turned on, the albums are made in the background; turned off, they stay as ordinary
    // albums, or are deleted when asked (never their photos). Nothing is written to the library's folders.
    if (dto.folderAlbums === true && !existing.folderAlbums) {
      await this.folderAlbums.queueSync(id);
    } else if (dto.folderAlbums === false && existing.folderAlbums) {
      await this.folderAlbums.removeAll(id, { removeAlbums: dto.removeFolderAlbums === true });
    } else if (library.folderAlbums && rulesChange) {
      // FL-1837: new rules change the albums made so far to match, or leave them and apply to new folders only
      await this.folderAlbums.applyToExisting(id, dto.folderAlbumExisting ?? 'match');
    }

    const foldersChanged =
      libraryPathsFingerprint(existing) !==
      libraryPathsFingerprint(library as { importPaths: string[]; exclusionPatterns: string[] });
    if (foldersChanged) {
      // A running scan was asked about the old folders; it stops, and the watcher follows the new ones.
      await this.eventRepository.emit('LibraryScanStop', { libraryId: id, reason: 'paths_changed' });
      await this.notifyWatchers(id);
    }

    const counts = await this.libraryRepository.getAssetCounts([library.id]);
    return mapLibrary({ ...library, assetCount: counts.get(library.id) ?? 0 });
  }

  /**
   * The first stage of removing a library (FL-78): what goes, what stays, and a token bound to the
   * library as it is now. Confirming with a stale token is refused, so a removal is never confirmed
   * against consequences nobody saw.
   */
  async getRemovalReview(id: string): Promise<LibraryRemovalReviewDto> {
    const library = await this.findOrFail(id);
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
      reviewToken: this.removalToken(library, counts),
    };
  }

  /**
   * The second stage: the typed name and the review token are checked against the library as it is
   * now — its permission was checked again by the endpoint — and only then is it removed.
   */
  async remove(auth: AuthDto, id: string, dto: LibraryRemovalDto): Promise<void> {
    const library = await this.findOrFail(id);
    if (dto.confirmName !== library.name) {
      throw new BadRequestException('Type the library name to confirm');
    }

    const counts = await this.libraryRepository.getRemovalCounts(id);
    if (dto.reviewToken !== this.removalToken(library, counts)) {
      throw new ConflictException('The library changed after it was reviewed. Review the removal again.');
    }

    await this.delete(id, auth, counts.photos + counts.videos);
  }

  private removalToken(
    library: { id: string; updatedAt: Date; importPaths: string[]; exclusionPatterns: string[] },
    counts: LibraryRemovalCounts,
  ) {
    return createHash('sha256')
      .update(
        JSON.stringify({
          id: library.id,
          updatedAt: new Date(library.updatedAt).toISOString(),
          folders: libraryPathsFingerprint(library),
          counts,
        }),
      )
      .digest('hex')
      .slice(0, 48);
  }

  private async getNeighbours(id: string | undefined): Promise<ImportPathNeighbour[]> {
    const libraries = await this.libraryRepository.getAll(false);
    return libraries
      .filter((library) => library.id !== id)
      .map(({ id, name, importPaths }) => ({ id, name, importPaths }));
  }

  private async requireValidImportPaths(importPaths: string[], id?: string) {
    const checks = await checkImportPaths(this.storageRepository, importPaths, {
      neighbours: await this.getNeighbours(id),
    });
    for (const check of checks) {
      if (!check.isValid) {
        throw new BadRequestException(`Invalid import path: ${check.message}`);
      }
    }
  }

  private requireValidExclusionPatterns(patterns: string[]) {
    const invalid = invalidExclusionPatterns(patterns);
    if (invalid.length > 0) {
      throw new BadRequestException(`Invalid exclusion pattern: ${invalid[0]}`);
    }
  }

  /** Tell the worker that watches folders to read this library again (FL-78). */
  private async notifyWatchers(id: string) {
    this.websocketRepository.serverSend('LibraryWatchUpdate', { id });
    await this.onWatchUpdate({ id });
  }

  @OnEvent({ name: 'LibraryWatchUpdate', server: true, workers: [FrameleafWorker.Microservices] })
  async onWatchUpdate({ id }: ArgOf<'LibraryWatchUpdate'>) {
    if (!this.watchLibraries) {
      return;
    }

    const library = await this.libraryRepository.get(id);
    if (!library) {
      await this.unwatch(id);
      return;
    }

    await this.watch(id);
  }

  /**
   * Remove a library: its scan stops, its watcher closes, and its items are removed in the
   * background. The files in its folders are never touched: they were only ever referenced.
   */
  async delete(id: string, auth?: AuthDto, itemCount?: number) {
    const library = await this.findOrFail(id);

    await this.libraryRepository.softDelete(id);
    await this.eventRepository.emit('LibraryScanStop', { libraryId: id, reason: 'library_removed' });
    await this.notifyWatchers(id);
    await this.jobRepository.queue({ name: JobName.LibraryDelete, data: { id } });

    const counts = itemCount === undefined ? await this.libraryRepository.getRemovalCounts(id) : undefined;
    const count = itemCount ?? counts!.photos + counts!.videos;
    await this.recordAdminEvents([
      { ...libraryEvent(auth, library, AdminAuditAction.LibraryDeleted), detail: String(count) },
    ]);
  }

  @OnJob({ name: JobName.LibraryDelete, queue: QueueName.Library })
  async handleDeleteLibrary(job: JobOf<JobName.LibraryDelete>): Promise<JobStatus> {
    const libraryId = job.id;

    await this.assetRepository.updateByLibraryId(libraryId, { deletedAt: new Date() });

    this.logger.debug(`Will delete all assets in library ${libraryId}`);
    for await (const assets of batched(
      this.libraryRepository.streamAssetIds(libraryId),
      JOBS_LIBRARY_PAGINATION_SIZE,
    )) {
      this.logger.debug(`Queueing deletion of ${assets.length} asset(s) in library ${libraryId}`);
      // their thumbnails, faces, search and text jobs would only wait in the queues for items that are gone
      await this.jobRepository.cancelAssetJobs(assets.map((asset) => asset.id));
      await this.jobRepository.queueAll(
        assets.map((asset) => ({ name: JobName.AssetDelete, data: { id: asset.id, deleteOnDisk: false } })),
      );
    }

    // with items left, the last one's removal deletes the library (FL-2057)
    if (await this.libraryRepository.deleteIfRemovedAndEmpty(libraryId)) {
      this.logger.log(`Deleted library ${libraryId}`);
    }

    return JobStatus.Success;
  }

  async queuePostSyncJobs(assetIds: string[]) {
    this.logger.debug(`Queuing sidecar discovery for ${assetIds.length} asset(s)`);

    // We queue a sidecar discovery which, in turn, queues metadata extraction
    await this.jobRepository.queueAll(
      assetIds.map((assetId) => ({
        name: JobName.SidecarCheck,
        data: { id: assetId, source: 'upload' },
      })),
    );
  }

  /**
   * Files the watcher saw disappear (FL-78). Each item goes offline — into the trash, back when its
   * file returns — exactly as a scan marks it; it is never removed outright, so its albums, faces,
   * descriptions and edits stay with it. And only when its folder is demonstrably still there: an
   * unmounted share makes every file "disappear" at once, and that is not a deletion.
   */
  @OnJob({ name: JobName.LibraryRemoveAsset, queue: QueueName.Library })
  async handleAssetRemoval(job: JobOf<JobName.LibraryRemoveAsset>): Promise<JobStatus> {
    const library = await this.libraryRepository.get(job.libraryId);
    if (!library) {
      return JobStatus.Skipped;
    }

    const roots = library.importPaths.map((importPath) => normalizeImportPath(importPath));
    const offline: string[] = [];
    const trashedOffline: string[] = [];
    const holdsFiles = new Map<string, boolean>();

    for (const assetPath of job.paths) {
      const root = roots.find((candidate) => isSameOrInside(assetPath, candidate));
      if (!root || !(await checkImportPathOnDisk(this.storageRepository, root)).isValid) {
        this.logger.warn(`Ignoring removal of ${assetPath} in library ${library.id}: its import folder is unavailable`);
        continue;
      }
      // An unmounted share leaves a readable, empty mount point. As in a scan, that is not every file being deleted.
      if (!holdsFiles.has(root)) {
        holdsFiles.set(root, await this.rootHoldsFiles(root));
      }
      if (!holdsFiles.get(root)) {
        this.logger.warn(`Ignoring removal of ${assetPath} in library ${library.id}: its import folder is empty`);
        continue;
      }

      // Only a file that is gone goes offline. A subfolder that lost its permission (EACCES, EPERM) or a share
      // error is "could not check", and the next scan decides.
      const gone = await this.storageRepository
        .stat(assetPath)
        .then(() => false)
        .catch((error: NodeJS.ErrnoException) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR');
      if (!gone) {
        continue;
      }

      const asset = await this.assetRepository.getByLibraryIdAndOriginalPath(library.id, assetPath);
      if (!asset || asset.isOffline) {
        continue;
      }

      (asset.deletedAt ? trashedOffline : offline).push(asset.id);
    }

    if (offline.length > 0) {
      await this.assetRepository.updateAll(offline, { isOffline: true, deletedAt: new Date() });
    }
    if (trashedOffline.length > 0) {
      await this.assetRepository.updateAll(trashedOffline, { isOffline: true });
    }

    return JobStatus.Success;
  }

  private async rootHoldsFiles(root: string) {
    for await (const batch of this.storageRepository.walkLibrary({
      pathsToCrawl: [root],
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

  private findOrFail(id: string) {
    return findOrFail(() => this.libraryRepository.get(id), 'Library');
  }
}
