import { ConflictException, Injectable } from '@nestjs/common';
import { dirname, join, relative, sep } from 'node:path';
import type { JobOf, SystemFlags } from 'src/types.js';
import { ErrorMessages } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  BootstrapEventPriority,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { ATTEMPT_SWEEP_COOLDOWN_MS, closeAttemptSweep } from 'src/utils/attempt-sweep.js';
import { attemptIdentity } from 'src/utils/attempt-tree.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { moveFileWithin } from 'src/utils/file-trash.js';
import { discoverMediaLocation } from 'src/utils/media-location.js';
import { FrameleafStartupError } from 'src/utils/misc.js';

const STARTUP_INTEGRITY_DOCS_URL =
  'Please see https://frameleaf.app/docs/admin/system-integrity/#folder-checks-at-start-up for more information.';
const ATTEMPT_SWEEP_INTERVAL_MS = 60_000;
const MOUNT_MARKER_FILE = '.frameleaf';
const LEGACY_MOUNT_MARKER_FILE = '.immich';
const ATTEMPTS_SUBDIR = '.attempts';
const GENERATED_CLEANUP_FOLDERS = [StorageFolder.Thumbnails, StorageFolder.EncodedVideo] as const;

interface MountPaths {
  folderPath: string;
  internalPath: string;
  externalPath: string;
}

const getMountPaths = (folder: StorageFolder): MountPaths => {
  const folderPath = StorageCore.getBaseFolder(folder);
  return {
    folderPath,
    internalPath: join(folderPath, MOUNT_MARKER_FILE),
    externalPath: `<UPLOAD_LOCATION>/${folder}/${MOUNT_MARKER_FILE}`,
  };
};

const isErrnoCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException)?.code === code;

const resolvePreviousMediaLocation = (
  savedLocation: string | undefined,
  envMediaLocation: string | undefined,
  currentLocation: string,
  samplePath: string,
): string => {
  if (savedLocation) {
    return savedLocation;
  }
  if (envMediaLocation) {
    return currentLocation;
  }
  return samplePath.startsWith('upload/') ? 'upload' : '/usr/src/app/upload';
};

const hasInconsistentSamplePaths = (previousLocation: string, samples: { path: string }[]): boolean => {
  const isWindowsPath = /^[a-z]:/i.test(previousLocation) || previousLocation.startsWith('\\\\');
  const trimmedSource =
    previousLocation.endsWith('/') || (isWindowsPath && previousLocation.endsWith('\\'))
      ? previousLocation.slice(0, -1)
      : previousLocation;
  const validPrefixes = [`${trimmedSource}/`, ...(isWindowsPath ? [`${trimmedSource}\\`] : [])];
  return samples.some(
    ({ path }) => path !== trimmedSource && validPrefixes.every((prefix) => !path.startsWith(prefix)),
  );
};

@Injectable()
export class StorageService extends BaseService {
  private sweepTimer?: NodeJS.Timeout;
  private activeSweep?: Promise<void>;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  startAttemptSweep(): void {
    this.sweepTimer ??= setInterval(
      () => void this.sweepAttemptOutputs({ cooldownMs: ATTEMPT_SWEEP_COOLDOWN_MS }),
      ATTEMPT_SWEEP_INTERVAL_MS,
    );
    this.sweepTimer.unref();
    void this.sweepAttemptOutputs({ cooldownMs: ATTEMPT_SWEEP_COOLDOWN_MS });
  }

  @OnEvent({ name: 'AppShutdown' })
  async stopAttemptSweep(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    await this.activeSweep;
    await closeAttemptSweep();
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup' })
  sweepAttemptOutputs(options?: { cooldownMs?: number }): Promise<void> {
    if (!this.activeSweep) {
      const targetRoots = GENERATED_CLEANUP_FOLDERS.map((folder) => StorageCore.getBaseFolder(folder));
      this.activeSweep = this.physicalFileRepository
        .sweepAttempts(targetRoots, options)
        .then((summary) => {
          if (summary?.deleted) {
            this.logger.log(`Attempt output cleanup: ${summary.deleted} files removed`);
          }
        })
        .catch((error) => {
          this.logger.warn(`Attempt output cleanup deferred: ${error}`);
        })
        .finally(() => {
          this.activeSweep = undefined;
        });
    }
    return this.activeSweep;
  }

  initializeMediaLocation(): void {
    const configured = this.configRepository.getEnv().storage.mediaLocation;
    const resolved = discoverMediaLocation(configured, (candidate) => this.storageRepository.existsSync(candidate));
    StorageCore.setMediaLocation(resolved);
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.StorageService })
  async onBootstrap(): Promise<void> {
    this.initializeMediaLocation();
    await this.verifySystemMountFolders();
    await this.reconcileMediaLocation();
  }

  @OnJob({ name: JobName.FileDelete, queue: QueueName.BackgroundTask })
  async handleDeleteFiles(job: JobOf<JobName.FileDelete>): Promise<JobStatus> {
    const { files, removedAssetId, removedAssetOwnerId, original, additionalOriginals } = job;
    if (removedAssetId && removedAssetOwnerId && !(await this.assetRepository.getById(removedAssetId))) {
      await this.eventRepository.emit('AssetDelete', { assetId: removedAssetId, userId: removedAssetOwnerId });
    }

    const moveToTrash = (from: string, to: string) => moveFileWithin(this.storageRepository, from, to);
    let deferredConflict: ConflictException | undefined;

    for (const filePath of files) {
      if (!filePath) {
        continue;
      }

      try {
        const retainedOriginal =
          original?.path === filePath ? original : additionalOriginals?.find((item) => item.path === filePath);

        const { deleted, references } = await this.physicalFileRepository.deleteUnreferencedPath(
          filePath,
          () => this.storageRepository.unlink(filePath),
          {
            removedAssetId,
            trash: {
              move: moveToTrash,
              ...(retainedOriginal && {
                original: {
                  checksum: Buffer.from(retainedOriginal.checksum, 'hex'),
                  sizeInBytes: retainedOriginal.sizeInBytes,
                  ownerId: retainedOriginal.ownerId,
                  assetId: retainedOriginal.assetId,
                  originalFileName: retainedOriginal.originalFileName,
                },
              }),
            },
          },
        );

        if (!deleted) {
          this.logger.debug(`Skipping delete for ${filePath}; ${references} reference(s) remain`);
        }
      } catch (error: any) {
        executionSignal()?.throwIfAborted();
        if (error instanceof ConflictException) {
          deferredConflict = error;
          continue;
        }
        this.logger.warn('Unable to remove file from disk', error);
      }
    }

    await this.pruneEmptyGeneratedDirectories(files).catch((error) => {
      this.logger.warn(`Unable to remove the folders the deleted files left empty: ${error}`);
    });

    if (deferredConflict) {
      throw deferredConflict;
    }

    return JobStatus.Success;
  }

  private async verifySystemMountFolders(): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.SystemFileMounts, async () => {
      const storedFlags = await this.systemMetadataRepository.get(SystemMetadataKey.SystemFlags);
      const flags: SystemFlags = {
        mountChecks: {} as Record<StorageFolder, boolean>,
        ...storedFlags,
      } as SystemFlags;
      flags.mountChecks ??= {} as Record<StorageFolder, boolean>;

      let flagsModified = false;
      this.logger.log(`Verifying system mount folder checks, current state: ${JSON.stringify(flags)}`);

      try {
        for (const folder of Object.values(StorageFolder)) {
          if (!flags.mountChecks[folder]) {
            this.logger.log(`Writing initial mount file for the ${folder} folder`);
            await this.initializeMountMarker(folder);
          }

          await this.assertFolderReadable(folder);
          await this.assertFolderWritable(folder);

          if (!flags.mountChecks[folder]) {
            flags.mountChecks[folder] = true;
            flagsModified = true;
          }
        }

        if (flagsModified) {
          await this.systemMetadataRepository.set(SystemMetadataKey.SystemFlags, flags);
          this.logger.log('Successfully enabled system mount folders checks');
        }

        this.logger.log('Successfully verified system mount folder checks');
        this.storageRepository.mkdirSync(StorageCore.getImportsFolder());
      } catch (error) {
        if (this.configRepository.getEnv().storage.ignoreMountCheckErrors) {
          this.logger.error(error as Error);
          this.logger.warn('Ignoring mount folder errors');
        } else {
          throw error;
        }
      }
    });
  }

  private async reconcileMediaLocation(): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.MediaLocation, async () => {
      const activeLocation = StorageCore.getMediaLocation();
      const sampleFiles = await this.assetRepository.getFileSamples();
      const persisted = await this.systemMetadataRepository.get(SystemMetadataKey.MediaLocation);

      if (sampleFiles.length > 0) {
        const previousLocation = resolvePreviousMediaLocation(
          persisted?.location,
          this.configRepository.getEnv().storage.mediaLocation,
          activeLocation,
          sampleFiles[0].path,
        );

        if (previousLocation !== activeLocation) {
          this.logger.log(`Media location changed (from=${previousLocation}, to=${activeLocation})`);
          if (hasInconsistentSamplePaths(previousLocation, sampleFiles)) {
            throw new Error(ErrorMessages.InconsistentMediaLocation);
          }

          this.logger.warn(
            `Detected a change to media location, performing an automatic migration of file paths from ${previousLocation} to ${activeLocation}, this may take awhile`,
          );
          await this.databaseRepository.migrateFilePaths(previousLocation, activeLocation);
        }
      }

      if (persisted?.location !== activeLocation) {
        await this.systemMetadataRepository.set(SystemMetadataKey.MediaLocation, { location: activeLocation });
      }
    });
  }

  private async pruneEmptyGeneratedDirectories(files: (string | null | undefined)[]): Promise<void> {
    const cleanupRoots = GENERATED_CLEANUP_FOLDERS.map((folder) => StorageCore.getBaseFolder(folder));
    const candidateDirs = new Set(
      files.filter((filePath): filePath is string => Boolean(filePath)).map((filePath) => dirname(filePath)),
    );

    for (const directory of candidateDirs) {
      const matchedRoot = cleanupRoots.find((root) => directory.startsWith(`${root}${sep}`));
      const [ownerSegment, ...nestedSegments] = matchedRoot ? relative(matchedRoot, directory).split(sep) : [];
      if (!matchedRoot || !ownerSegment || nestedSegments.length === 0) {
        continue;
      }

      try {
        await this.pruneStoppedAttemptDirs(directory);
        const ownerRoot = join(matchedRoot, ownerSegment);
        for (let cursor = directory; cursor !== ownerRoot; cursor = dirname(cursor)) {
          if (!(await this.storageRepository.removeDirIfEmpty(cursor))) {
            break;
          }
        }
      } catch (error) {
        this.logger.warn(`Unable to remove empty folders in ${directory}: ${error}`);
      }
    }
  }

  private async pruneStoppedAttemptDirs(directory: string): Promise<void> {
    const attemptsRoot = join(directory, ATTEMPTS_SUBDIR);
    const jobEntries = await this.storageRepository.readdir(attemptsRoot).catch(() => []);
    const claims: NonNullable<ReturnType<typeof attemptIdentity>>[] = [];

    for (const jobDir of jobEntries) {
      const tokenEntries = await this.storageRepository.readdir(join(attemptsRoot, jobDir)).catch(() => []);
      for (const tokenDir of tokenEntries) {
        const identity = attemptIdentity(join(attemptsRoot, jobDir, tokenDir, '_'));
        if (identity) {
          claims.push(identity);
        }
      }
    }

    const stoppedClaims = await this.jobRepository.getStoppedClaims(claims);
    for (const { jobId, token } of claims) {
      if (stoppedClaims.has(`${jobId}/${token}`)) {
        await this.storageRepository.removeEmptyDirs(join(attemptsRoot, jobId, token), true);
        await this.storageRepository.removeDirIfEmpty(join(attemptsRoot, jobId));
      }
    }

    await this.storageRepository.removeDirIfEmpty(attemptsRoot);
  }

  private async assertFolderReadable(folder: StorageFolder): Promise<void> {
    const { folderPath, internalPath, externalPath } = getMountPaths(folder);
    try {
      try {
        await this.storageRepository.readFile(internalPath);
      } catch (error) {
        if (!isErrnoCode(error, 'ENOENT')) {
          throw error;
        }
        const legacyMarker = join(folderPath, LEGACY_MOUNT_MARKER_FILE);
        await this.storageRepository.readFile(legacyMarker);
        await this.storageRepository.rename(legacyMarker, internalPath);
      }
    } catch (error) {
      this.logger.error(`Failed to read (${internalPath}): ${error}`);
      throw new FrameleafStartupError(
        `Failed to read: "${externalPath} (${internalPath}) - ${STARTUP_INTEGRITY_DOCS_URL}"`,
      );
    }
  }

  private async initializeMountMarker(folder: StorageFolder): Promise<void> {
    const { folderPath, internalPath, externalPath } = getMountPaths(folder);
    try {
      this.storageRepository.mkdirSync(folderPath);
      await this.storageRepository.createFile(internalPath, Buffer.from(Date.now().toString()));
    } catch (error) {
      if (isErrnoCode(error, 'EEXIST')) {
        this.logger.warn('Found existing mount file, skipping creation');
        return;
      }
      this.logger.error(`Failed to create ${internalPath}: ${error}`);
      throw new FrameleafStartupError(`Failed to create "${externalPath} - ${STARTUP_INTEGRITY_DOCS_URL}"`);
    }
  }

  private async assertFolderWritable(folder: StorageFolder): Promise<void> {
    const { internalPath, externalPath } = getMountPaths(folder);
    try {
      await this.storageRepository.overwriteFile(internalPath, Buffer.from(Date.now().toString()));
    } catch (error) {
      this.logger.error(`Failed to write ${internalPath}: ${error}`);
      throw new FrameleafStartupError(`Failed to write "${externalPath} - ${STARTUP_INTEGRITY_DOCS_URL}"`);
    }
  }
}
