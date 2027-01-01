import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { basename, dirname, extname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type {
  IIntegrityDeleteReportTypeJob,
  IIntegrityDeleteReportsJob,
  IIntegrityJob,
  IIntegrityMissingFilesJob,
  IIntegrityPathWithChecksumJob,
  IIntegrityPathWithReportJob,
  IIntegrityUntrackedFilesJob,
  IntegrityCheckHistoryEntry,
} from 'src/types.js';
import { JOBS_LIBRARY_PAGINATION_SIZE } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  IntegrityCheckOneResponseDto,
  IntegrityCheckRunsResponseDto,
  IntegrityFindingAssetsDto,
  IntegrityFindingAssetsResponseDto,
  IntegrityGetReportDto,
  IntegrityOverviewResponseDto,
  IntegrityRemakeMissingResponseDto,
  IntegrityReportClearResponseDto,
  IntegrityReportResponseDto,
  IntegrityReportSummaryResponseDto,
  IntegrityUnreachableFolder,
} from 'src/dtos/integrity.dto.js';
import {
  AssetFileType,
  AssetStatus,
  CacheControl,
  ChecksumAlgorithm,
  FrameleafWorker,
  IntegrityReport,
  JobName,
  JobStatus,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { accountFolders, ownerOfFolder } from 'src/services/found-files.service.js';
import { advanceExecutionProgress, executionSignal } from 'src/utils/execution-signal.js';
import { moveFileWithin } from 'src/utils/file-trash.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { madeFile } from 'src/utils/made-file.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { batched, handlePromiseError } from 'src/utils/misc.js';
import { unreachableRoots } from 'src/utils/storage-reach.js';

/** Maximum number of completed/stopped/paused check entries retained in recent history. */
export const INTEGRITY_HISTORY_KEPT = 30;

const FINDING_ASSETS_LIMIT = 10_000;
const CHECKSUM_PROGRESS_EVERY = 100;
const STAT_CONCURRENCY = 32;
const CHECKSUM_REFRESH_CONCURRENCY = 4;
const UNIFIED_SCAN_PROGRESS_EVERY = 2000;
const UNIFIED_SCAN_LIVENESS_MS = 30_000;
const RESOLVED_REPORT_BATCH_SIZE = 1000;
const FIX_REPORTED_PAGE_SIZE = 1000;
const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** FL-2468: what kind of file an older integrity list row points to. */
export const classifyReportFileKind = (
  path: string,
  fileAssetId: string | null | undefined,
  fileAssetType?: string | null,
): 'photo' | 'video' | 'sidecar' | 'made' | 'other' => {
  if (fileAssetId) {
    return fileAssetType === AssetFileType.Sidecar || mimeTypes.isSidecar(path) ? 'sidecar' : 'made';
  }
  if (madeFile(path) !== null) {
    return 'made';
  }
  if (mimeTypes.isSidecar(path)) {
    return 'sidecar';
  }
  if (mimeTypes.isVideo(path)) {
    return 'video';
  }
  if (mimeTypes.isImage(path)) {
    return 'photo';
  }
  return 'other';
};

const normalizeRootPath = (root: string): string => root.replace(/\/+$/, '') || '/';

const createChecksumHasher = (algorithm?: string | null) => {
  switch (algorithm) {
    case ChecksumAlgorithm.sha256File: {
      return createHash('sha256');
    }
    case ChecksumAlgorithm.sha1Path: {
      return null;
    }
    default: {
      return createHash('sha1');
    }
  }
};

const getDeleteTargetProperties = (type?: IntegrityReport): readonly ('assetId' | 'fileAssetId' | undefined)[] => {
  switch (type) {
    case IntegrityReport.ChecksumFail: {
      return ['assetId'];
    }
    case IntegrityReport.MissingFile: {
      return ['assetId', 'fileAssetId'];
    }
    case IntegrityReport.UntrackedFile: {
      return [undefined];
    }
    default: {
      return [undefined, 'assetId', 'fileAssetId'];
    }
  }
};

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const output = Array.from<R>({ length: items.length });
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        output[index] = await fn(items[index]);
      }
    }),
  );

  return output;
}

/**
 * Formats a CSV text cell while neutralizing spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`).
 */
export const csvText = (value: string | null): string => {
  if (value === null) {
    return '';
  }
  const safeValue = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return `"${safeValue.replaceAll('"', '""')}"`;
};

@Injectable()
export class IntegrityService extends BaseService {
  @Inject(FoundFileRepository)
  private foundFileRepository!: FoundFileRepository;

  private cronsRegistered = false;
  private overviewInFlight?: Promise<IntegrityOverviewResponseDto>;

  /**
   * Registers stopped cron entries so configured schedules remain readable while overnight
   * orchestration controls actual check execution.
   */
  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  onConfigInit({ newConfig }: ArgOf<'ConfigInit'>): void {
    const { untrackedFiles, missingFiles, checksumFiles } = newConfig.integrityChecks;

    this.cronRepository.create({
      name: 'integrityUntrackedFiles',
      expression: untrackedFiles.cronExpression,
      onTick: () =>
        handlePromiseError(
          this.jobRepository.queue({ name: JobName.IntegrityUntrackedFilesQueueAll, data: {} }),
          this.logger,
        ),
      start: false,
    });

    this.cronRepository.create({
      name: 'integrityMissingFiles',
      expression: missingFiles.cronExpression,
      onTick: () =>
        handlePromiseError(
          this.jobRepository.queue({ name: JobName.IntegrityMissingFilesQueueAll, data: {} }),
          this.logger,
        ),
      start: false,
    });

    this.cronRepository.create({
      name: 'integrityChecksumFiles',
      expression: checksumFiles.cronExpression,
      onTick: () =>
        handlePromiseError(this.jobRepository.queue({ name: JobName.IntegrityChecksumFiles, data: {} }), this.logger),
      start: false,
    });

    this.cronsRegistered = true;
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>): void {
    if (!this.cronsRegistered) {
      return;
    }

    const { untrackedFiles, missingFiles, checksumFiles } = newConfig.integrityChecks;
    this.cronRepository.update({
      name: 'integrityUntrackedFiles',
      expression: untrackedFiles.cronExpression,
      start: false,
    });
    this.cronRepository.update({
      name: 'integrityMissingFiles',
      expression: missingFiles.cronExpression,
      start: false,
    });
    this.cronRepository.update({
      name: 'integrityChecksumFiles',
      expression: checksumFiles.cronExpression,
      start: false,
    });
  }

  getIntegrityReportSummary(): Promise<IntegrityReportSummaryResponseDto> {
    return this.integrityRepository.getIntegrityReportSummary();
  }

  async getIntegrityCheckRuns(): Promise<IntegrityCheckRunsResponseDto> {
    const runs = (await this.systemMetadataRepository.get(SystemMetadataKey.IntegrityCheckRuns)) ?? {};
    return {
      [IntegrityReport.ChecksumFail]: runs[IntegrityReport.ChecksumFail]?.lastRunAt ?? null,
      [IntegrityReport.MissingFile]: runs[IntegrityReport.MissingFile]?.lastRunAt ?? null,
      [IntegrityReport.UntrackedFile]: runs[IntegrityReport.UntrackedFile]?.lastRunAt ?? null,
    };
  }

  getIntegrityOverview(): Promise<IntegrityOverviewResponseDto> {
    this.overviewInFlight ??= this.loadIntegrityOverview().finally(() => {
      this.overviewInFlight = undefined;
    });
    return this.overviewInFlight;
  }

  private async loadIntegrityOverview(): Promise<IntegrityOverviewResponseDto> {
    const [counts, unreachable, runs, history] = await Promise.all([
      this.integrityRepository.getFindingsOverview(Object.keys(mimeTypes.raw)),
      this.loadUnreachableFolders(),
      this.systemMetadataRepository.get(SystemMetadataKey.IntegrityCheckRuns),
      this.systemMetadataRepository.get(SystemMetadataKey.IntegrityCheckHistory),
    ]);

    const running = Object.values(IntegrityReport).flatMap((type) => {
      const active = runs?.[type]?.current;
      return active ? [{ type, startedAt: active.startedAt, done: active.done, total: active.batches }] : [];
    });

    return {
      missing: counts.missing,
      missingKinds: counts.missingKinds,
      damaged: counts.damaged,
      unreadable: counts.unreadable,
      stray: counts.stray,
      rawToMatch: counts.rawToMatch,
      unreachable,
      running,
      history: history?.entries ?? [],
    };
  }

  async getFindingAssetIds({ kind }: IntegrityFindingAssetsDto): Promise<IntegrityFindingAssetsResponseDto> {
    return { assetIds: await this.integrityRepository.getFindingAssetIds(kind, FINDING_ASSETS_LIMIT) };
  }

  async stopIntegrityChecks(): Promise<IntegrityOverviewResponseDto> {
    const requestedAt = new Date().toISOString();
    await this.systemMetadataRepository.set(SystemMetadataKey.IntegrityCheckStop, { requestedAt });
    await this.jobRepository.empty(QueueName.IntegrityCheck);

    const runs = (await this.systemMetadataRepository.get(SystemMetadataKey.IntegrityCheckRuns)) ?? {};
    for (const type of Object.values(IntegrityReport)) {
      const active = runs[type]?.current;
      if (active && (await this.systemMetadataRepository.clearIntegrityRun(type, active.runId))) {
        await this.appendHistoryEntry(type, active.startedAt, 'stopped', null);
      }
    }

    this.overviewInFlight = undefined;
    return this.loadIntegrityOverview();
  }

  async getIntegrityReport(dto: IntegrityGetReportDto, auth?: AuthDto): Promise<IntegrityReportResponseDto> {
    const page = await this.integrityRepository.getIntegrityReport(
      { cursor: dto.cursor, limit: dto.limit ?? 100 },
      dto.type,
    );
    if (page.items.length === 0) {
      return { items: [], nextCursor: page.nextCursor };
    }
    const needLookup = page.items.filter((item) => !item.photoOwnerId).map((item) => item.path);
    const [foundOwners, users] = await Promise.all([
      needLookup.length > 0 && this.foundFileRepository
        ? this.foundFileRepository.getOwnersByPaths(needLookup)
        : Promise.resolve(new Map<string, string>()),
      this.userRepository.getList({ withDeleted: true }),
    ]);
    const userById = new Map(users.map((user) => [user.id, user]));
    const folderOwners = users.map((user) => ({ id: user.id, folders: accountFolders(user) }));

    return {
      items: page.items.map((item) => {
        const ownerId =
          item.photoOwnerId ?? foundOwners.get(item.path) ?? ownerOfFolder(folderOwners, item.path)?.id ?? null;
        const ownerName = ownerId ? (userById.get(ownerId)?.name ?? null) : null;
        const viewable = !ownerId || !auth || ownerId === auth.user.id;
        return {
          id: item.id,
          type: item.type,
          path: item.path,
          assetId: item.assetId,
          originalFileName: item.originalFileName,
          fileKind: classifyReportFileKind(item.path, item.fileAssetId, item.fileAssetType),
          ownerId,
          ownerName,
          viewable,
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  getIntegrityReportCsv(type: IntegrityReport): Readable {
    const reports = this.integrityRepository.streamIntegrityReports(type);

    async function* serializeCsv() {
      yield 'id,type,assetId,fileAssetId,originalFileName,path\n';
      for await (const item of reports) {
        yield `${item.id},${item.type},${item.assetId},${item.fileAssetId},${csvText(item.originalFileName)},${csvText(item.path)}\n`;
      }
    }

    return Readable.from(serializeCsv());
  }

  /**
   * FL-2458 / FL-2468: the account a report row belongs to, from its photo, found-file record, or account folder.
   */
  private async resolveReportOwner(id: string, path: string): Promise<string | null> {
    return (
      (await this.integrityRepository.getReportPhotoOwner(id)) ??
      (this.foundFileRepository ? await this.foundFileRepository.getOwnerByPath(path) : null) ??
      ownerOfFolder(
        (await this.userRepository.getList({ withDeleted: true })).map((user) => ({
          id: user.id,
          folders: accountFolders(user),
        })),
        path,
      )?.id ??
      null
    );
  }

  /**
   * FL-2458: a file is its account's to download, an administrator's too only when it is nobody's. An account that
   * is being deleted still has its folder.
   */
  async getIntegrityReportFile(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    const { path } = await this.integrityRepository.getById(id);
    const ownerId = await this.resolveReportOwner(id, path);
    if (ownerId && ownerId !== auth.user.id) {
      throw new ForbiddenException('This file belongs to another account');
    }
    return new FileDownloadResponse({
      path,
      fileName: basename(path),
      contentType: 'application/octet-stream',
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  async deleteIntegrityReport(userId: string, id: string): Promise<void> {
    const { path, assetId, fileAssetId } = await this.integrityRepository.getById(id);
    const ownerId = await this.resolveReportOwner(id, path);
    if (ownerId && ownerId !== userId) {
      throw new ForbiddenException('This file belongs to another account');
    }

    if (assetId && (await this.findEncryptedAssetIds([{ assetId, path }])).has(assetId)) {
      await this.integrityRepository.deleteById(id);
      return;
    }

    if (assetId) {
      await this.assetRepository.updateAll([assetId], {
        deletedAt: new Date(),
        status: AssetStatus.Trashed,
      });
      await this.eventRepository.emit('AssetTrashAll', { assetIds: [assetId], userId });
      await this.integrityRepository.deleteById(id);
      return;
    }

    if (fileAssetId) {
      await this.assetRepository.deleteFiles([{ id: fileAssetId }]);
      return;
    }

    const trackedPaths = await this.integrityRepository.getTrackedPaths([path]);
    if (trackedPaths.length === 0 && !(await isLockedPath(path))) {
      await this.physicalFileRepository.deleteUnreferencedPath(path, () => this.storageRepository.unlink(path), {
        trash: this.createOriginalTrashMover(),
      });
    }
    await this.integrityRepository.deleteById(id);
  }

  async dismissIntegrityReport(id: string): Promise<void> {
    await this.integrityRepository.getById(id);
    await this.integrityRepository.deleteById(id);
  }

  async clearIntegrityReports(type: IntegrityReport): Promise<IntegrityReportClearResponseDto> {
    const cleared = await this.integrityRepository.deleteByType(type);
    return { cleared };
  }

  /**
   * FL-2466: queue thumbnail and playback copy regeneration for missing derived files, skipping every photo
   * whose original is missing or damaged and every folder that cannot be reached right now.
   */
  async remakeMissingDerivedFiles(): Promise<IntegrityRemakeMissingResponseDto> {
    const [rows, libraries] = await Promise.all([
      this.integrityRepository.getRemakeableMissingFiles(),
      this.libraryRepository.getAll().catch(() => []),
    ]);
    if (rows.length === 0) {
      return { queued: 0, previews: 0, videos: 0, skipped: 0 };
    }
    const unreachable = await unreachableRoots(this.storageRepository, libraries);
    const unreachablePrefixes = unreachable.map((root) => `${normalizeRootPath(root.path)}/`);
    const isUnreachable = (filePath: string) => unreachablePrefixes.some((prefix) => filePath.startsWith(prefix));

    const previewAssetIds = new Set<string>();
    const videoAssetIds = new Set<string>();
    const queuedReportIds: string[] = [];
    let skipped = 0;

    for (const row of rows) {
      if (row.originalTroubled || isUnreachable(row.filePath) || isUnreachable(row.originalPath)) {
        skipped++;
        continue;
      }
      if (row.fileType === AssetFileType.EncodedVideo) {
        videoAssetIds.add(row.assetId);
      } else {
        previewAssetIds.add(row.assetId);
      }
      queuedReportIds.push(row.reportId);
    }

    const jobs = [
      ...[...previewAssetIds].map((id) => ({ name: JobName.AssetGenerateThumbnails as const, data: { id } })),
      ...[...videoAssetIds].map((id) => ({ name: JobName.AssetEncodeVideo as const, data: { id } })),
    ];
    if (jobs.length > 0) {
      await this.jobRepository.queueAll(jobs);
    }
    if (queuedReportIds.length > 0) {
      await this.integrityRepository.deleteByIds(queuedReportIds);
    }
    return {
      queued: queuedReportIds.length,
      previews: previewAssetIds.size,
      videos: videoAssetIds.size,
      skipped,
    };
  }

  async checkOne(assetId: string): Promise<IntegrityCheckOneResponseDto> {
    const asset = await this.integrityRepository.getAssetChecksum(assetId);
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }

    const result = await this.verifyAssetChecksum(
      asset.originalPath,
      asset.checksum,
      asset.checksumAlgorithm,
      asset.assetId,
      asset.reportId,
    );
    return { result };
  }

  @OnJob({ name: JobName.IntegrityUntrackedFilesQueueAll, queue: QueueName.IntegrityCheck })
  async handleUntrackedFilesQueueAll({
    refreshOnly,
    manual,
    includeMissing,
    skipExternalLibrariesSince,
  }: IIntegrityJob = {}): Promise<JobStatus> {
    await this.enqueueUntrackedRefreshes();

    if (refreshOnly) {
      this.logger.log('Refresh complete.');
      return JobStatus.Success;
    }

    if (includeMissing) {
      return this.executeUnifiedDiskScan({ manual, skipExternalLibrariesSince });
    }

    this.logger.log('Scanning for untracked files...');
    const runId = await this.beginCheckRun(IntegrityReport.UntrackedFile);

    const assetRoots = [StorageFolder.EncodedVideo, StorageFolder.Library, StorageFolder.Upload].map((folder) =>
      StorageCore.getBaseFolder(folder),
    );
    const assetWalk = this.storageRepository.walk({
      pathsToCrawl: assetRoots,
      includeHidden: false,
      includeSidecars: true,
      take: JOBS_LIBRARY_PAGINATION_SIZE,
    });
    const thumbWalk = this.storageRepository.walk({
      pathsToCrawl: [StorageCore.getBaseFolder(StorageFolder.Thumbnails)],
      includeHidden: false,
      take: JOBS_LIBRARY_PAGINATION_SIZE,
    });

    async function* walkBatches() {
      for await (const paths of assetWalk) {
        yield ['asset', paths] as const;
      }
      for await (const paths of thumbWalk) {
        yield ['asset_file', paths] as const;
      }
    }

    let queuedFiles = 0;
    let batches = 0;
    for await (const [type, paths] of walkBatches()) {
      await this.jobRepository.queue({
        name: JobName.IntegrityUntrackedFiles,
        data: {
          type,
          paths,
          runId,
          ...(manual && { manual }),
        },
      });
      queuedFiles += paths.length;
      batches++;
      this.logger.log(`Queued untracked check of ${paths.length} file(s) (${queuedFiles} so far)`);
    }

    await this.advanceCheckRun(IntegrityReport.UntrackedFile, runId, { batches });
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityUntrackedFiles, queue: QueueName.IntegrityCheck })
  async handleUntrackedFiles({ runId, ...job }: IIntegrityUntrackedFilesJob): Promise<JobStatus> {
    const status = await this.evaluateUntrackedBatch(job);
    await this.advanceCheckRun(IntegrityReport.UntrackedFile, runId, { finished: 1 });
    return status;
  }

  @OnJob({ name: JobName.IntegrityUntrackedFilesRefresh, queue: QueueName.IntegrityCheck })
  async handleUntrackedRefresh({ items }: IIntegrityPathWithReportJob): Promise<JobStatus> {
    this.logger.log(`Processing batch of ${items.length} reports to check if they are out of date.`);

    const trackedRows =
      items.length > 0 ? await this.integrityRepository.getTrackedPaths(items.map(({ path }) => path)) : [];
    const trackedSet = new Set(trackedRows.map(({ path }) => path));

    const staleIds = await mapBounded(items, STAT_CONCURRENCY, async ({ reportId, path }) => {
      if (trackedSet.has(path)) {
        return reportId;
      }
      return (await this.probePathExists(path)) === false ? reportId : undefined;
    });

    const idsToDelete = staleIds.filter((id): id is string => Boolean(id));
    if (idsToDelete.length > 0) {
      await this.integrityRepository.deleteByIds(idsToDelete);
    }

    this.logger.log(`Processed ${items.length} paths and found ${idsToDelete.length} report(s) out of date.`);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityMissingFilesQueueAll, queue: QueueName.IntegrityCheck })
  async handleMissingFilesQueueAll({
    refreshOnly,
    skipExternalLibrariesSince,
  }: IIntegrityJob = {}): Promise<JobStatus> {
    if (refreshOnly) {
      await this.enqueueMissingRefreshes();
      return JobStatus.Success;
    }

    this.logger.log('Scanning for missing files...');
    const runId = await this.beginCheckRun(IntegrityReport.MissingFile);

    const recentLibraryIds = skipExternalLibrariesSince
      ? await this.integrityRepository.getRecentlyScannedLibraryIds(new Date(skipExternalLibrariesSince))
      : new Set<string>();

    const sourceStream =
      recentLibraryIds.size > 0
        ? this.integrityRepository.streamAssetPathsForUnifiedScan()
        : this.integrityRepository.streamAssetPathsForMissingFiles();

    async function* candidateItems() {
      for await (const row of sourceStream) {
        const libraryId = 'libraryId' in row && typeof row.libraryId === 'string' ? row.libraryId : null;
        if (!row.reportId && libraryId && recentLibraryIds.has(libraryId)) {
          continue;
        }
        yield row.assetId
          ? { path: row.path, reportId: row.reportId, assetId: row.assetId, fileAssetId: null }
          : { path: row.path, reportId: row.reportId, assetId: null, fileAssetId: row.fileAssetId };
      }
    }

    let queuedFiles = 0;
    let batches = 0;
    for await (const items of batched(candidateItems(), JOBS_LIBRARY_PAGINATION_SIZE)) {
      await this.jobRepository.queue({
        name: JobName.IntegrityMissingFiles,
        data: { items, runId },
      });
      batches++;
      queuedFiles += items.length;
      this.logger.log(`Queued missing check of ${items.length} file(s) (${queuedFiles} so far)`);
    }

    await this.advanceCheckRun(IntegrityReport.MissingFile, runId, { batches });
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityMissingFiles, queue: QueueName.IntegrityCheck })
  async handleMissingFiles({ runId, ...job }: IIntegrityMissingFilesJob): Promise<JobStatus> {
    const status = await this.evaluateMissingBatch(job);
    await this.advanceCheckRun(IntegrityReport.MissingFile, runId, { finished: 1 });
    return status;
  }

  @OnJob({ name: JobName.IntegrityMissingFilesRefresh, queue: QueueName.IntegrityCheck })
  async handleMissingRefresh({ items }: IIntegrityPathWithReportJob): Promise<JobStatus> {
    this.logger.log(`Processing batch of ${items.length} reports to check if they are out of date.`);

    const resolvedIds = await mapBounded(items, STAT_CONCURRENCY, async ({ reportId, path }) =>
      (await this.probePathExists(path)) === true ? reportId : undefined,
    );

    const idsToDelete = resolvedIds.filter((id): id is string => Boolean(id));
    if (idsToDelete.length > 0) {
      await this.integrityRepository.deleteByIds(idsToDelete);
    }

    this.logger.log(`Processed ${items.length} paths and found ${idsToDelete.length} report(s) out of date.`);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityChecksumFiles, queue: QueueName.IntegrityCheck })
  async handleChecksumFiles({ refreshOnly, manual }: IIntegrityJob = {}): Promise<JobStatus> {
    if (refreshOnly) {
      await this.enqueueChecksumRefreshes();
      return JobStatus.Success;
    }

    const {
      integrityChecks: {
        checksumFiles: { timeLimit, percentageLimit },
      },
    } = await this.getConfig({ withCache: true });

    this.logger.log(
      `Checking file checksums... (will run for up to ${(timeLimit / (60 * 60 * 1000)).toFixed(2)} hours or until ${(percentageLimit * 100).toFixed(2)}% of assets are processed)`,
    );

    const startedAtMs = Date.now();
    const runStartedAt = new Date(startedAtMs).toISOString();
    const { count: totalAssets } = await this.integrityRepository.getAssetCount();
    const checkpoint = await this.systemMetadataRepository.get(SystemMetadataKey.IntegrityChecksumCheckpoint);
    const startMarker = checkpoint?.date ? new Date(checkpoint.date) : undefined;

    this.logger.log(`Processing assets from ${startMarker?.toISOString() ?? 'beginning'}`);

    const runId = await this.beginCheckRun(IntegrityReport.ChecksumFail);
    await this.systemMetadataRepository.updateIntegrityRun(IntegrityReport.ChecksumFail, runId, {
      batches: Math.max(0, Math.min(totalAssets, Math.ceil(totalAssets * percentageLimit))),
    });

    let processed = 0;
    let encrypted = 0;
    let lastCreatedAt: Date | undefined;
    let stopped = false;

    const logProgress = () => {
      const avgMs = ((Date.now() - startedAtMs) / processed).toFixed(2);
      const pct = ((processed / totalAssets) * 100).toFixed(2);
      this.logger.log(`Processed ${processed} files so far... (avg. ${avgMs} ms/asset, ${pct}% of all assets)`);
    };

    const assets = this.integrityRepository.streamAssetChecksums(startMarker, { rereadRecent: Boolean(manual) });
    for await (const { originalPath, checksum, checksumAlgorithm, createdAt, assetId, reportId } of assets) {
      const verdict = await this.verifyAssetChecksum(originalPath, checksum, checksumAlgorithm, assetId, reportId);
      if (verdict === 'encrypted') {
        encrypted++;
      }

      processed++;

      if (processed % CHECKSUM_PROGRESS_EVERY === 0) {
        logProgress();
        await this.systemMetadataRepository.updateIntegrityRun(IntegrityReport.ChecksumFail, runId, {
          finished: CHECKSUM_PROGRESS_EVERY,
        });
        if (await this.isStopRequestedSince(runStartedAt)) {
          this.logger.log('Stopped by an administrator.');
          lastCreatedAt = createdAt;
          stopped = true;
          break;
        }
      }

      if (Date.now() > startedAtMs + timeLimit || processed > totalAssets * percentageLimit) {
        this.logger.log('Reached stop criteria.');
        lastCreatedAt = createdAt;
        break;
      }
    }

    await this.systemMetadataRepository.set(SystemMetadataKey.IntegrityChecksumCheckpoint, {
      date: lastCreatedAt?.toISOString(),
    });
    logProgress();
    if (!stopped) {
      await this.fixReported(IntegrityReport.ChecksumFail);
    }

    if (lastCreatedAt) {
      this.logger.log(`Finished checksum job, will continue from ${lastCreatedAt.toISOString()}.`);
      if (await this.systemMetadataRepository.clearIntegrityRun(IntegrityReport.ChecksumFail, runId)) {
        await this.appendHistoryEntry(
          IntegrityReport.ChecksumFail,
          runStartedAt,
          stopped ? 'stopped' : 'paused',
          processed - encrypted,
          encrypted,
        );
      }
    } else {
      this.logger.log('Finished checksum job, covered all assets.');
      if (await this.systemMetadataRepository.completeIntegrityRun(IntegrityReport.ChecksumFail, runId, new Date())) {
        await this.appendHistoryEntry(
          IntegrityReport.ChecksumFail,
          runStartedAt,
          'completed',
          processed - encrypted,
          encrypted,
        );
      }
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityChecksumFilesRefresh, queue: QueueName.IntegrityCheck })
  async handleChecksumRefresh({ items }: IIntegrityPathWithChecksumJob): Promise<JobStatus> {
    this.logger.log(`Processing batch of ${items.length} reports to check if they are out of date.`);

    const staleIds = await mapBounded(
      items,
      CHECKSUM_REFRESH_CONCURRENCY,
      async ({ reportId, path, checksum, checksumAlgorithm }) => {
        if (!checksum) {
          return reportId;
        }

        const hasher = createChecksumHasher(checksumAlgorithm);
        if (!hasher || (await isLockedPath(path))) {
          return reportId;
        }

        try {
          await pipeline([
            this.storageRepository.createPlainReadStream(path),
            new Writable({
              write(chunk, _encoding, callback) {
                hasher.update(chunk);
                callback();
              },
            }),
          ]);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return reportId;
          }
          throw error;
        }

        return Buffer.from(checksum, 'hex').equals(hasher.digest()) ? reportId : undefined;
      },
    );

    const idsToDelete = staleIds.filter((id): id is string => Boolean(id));
    if (idsToDelete.length > 0) {
      await this.integrityRepository.deleteByIds(idsToDelete);
    }

    this.logger.log(`Processed ${items.length} paths and found ${idsToDelete.length} report(s) out of date.`);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityDeleteReportType, queue: QueueName.IntegrityCheck })
  async handleDeleteAllIntegrityReports({ type }: IIntegrityDeleteReportTypeJob): Promise<JobStatus> {
    this.logger.log(`Deleting all entries for ${type ?? 'all types of'} integrity report`);

    for (const property of getDeleteTargetProperties(type)) {
      const stream = this.integrityRepository.streamIntegrityReportsByProperty(property, type);
      for await (const reports of batched(stream, JOBS_LIBRARY_PAGINATION_SIZE)) {
        await this.jobRepository.queue({
          name: JobName.IntegrityDeleteReports,
          data: { reports },
        });
        this.logger.log(`Queued ${reports.length} reports to delete.`);
      }
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.IntegrityDeleteReports, queue: QueueName.IntegrityCheck })
  async handleDeleteIntegrityReports({ reports }: IIntegrityDeleteReportsJob): Promise<JobStatus> {
    // FL-2465: photos are only moved to Trash one at a time. This also stops a job queued before an upgrade.
    const pathReports = reports.filter((report) => !report.assetId && !report.fileAssetId);
    if (reports.length > 0 && pathReports.length === 0) {
      this.logger.log(`Skipped ${reports.length} reports: photos are only moved to Trash one at a time.`);
      return JobStatus.Skipped;
    }

    let removed = 0;
    if (pathReports.length > 0) {
      // FL-2458: a whole list removes only what Frameleaf made. Any other file may be somebody's only copy,
      // and so may the preview of a photo whose original is missing or damaged.
      const made = pathReports.map((report) => ({ report, file: madeFile(report.path) }));
      const troubled = await this.foundFileRepository.troubledAssetIds(
        made.flatMap(({ file }) => (file?.kind === 'photo' ? [file.id] : [])),
      );
      const removable = made
        .filter(({ file }) => file && (file.kind === 'face' || !troubled.has(file.id)))
        .map(({ report }) => report);
      removed = removable.length;

      const tracked = await this.integrityRepository.getTrackedPaths(removable.map(({ path }) => path));
      const trackedSet = new Set(tracked.map(({ path }) => path));
      const trash = this.createOriginalTrashMover();

      for (const { path } of removable) {
        if (trackedSet.has(path) || (await isLockedPath(path))) {
          continue;
        }
        await this.physicalFileRepository
          .deleteUnreferencedPath(path, () => this.storageRepository.unlink(path), { trash })
          .catch(() => void 0);
      }
      if (removable.length > 0) {
        await this.integrityRepository.deleteByIds(removable.map(({ id }) => id));
      }
    }

    this.logger.log(`Deleted ${removed} reports, kept ${reports.length - removed} whose files may be the only copy.`);
    return JobStatus.Success;
  }

  private async loadUnreachableFolders(): Promise<IntegrityUnreachableFolder[]> {
    const libraries = await this.libraryRepository.getAll().catch(() => []);
    const roots = await unreachableRoots(this.storageRepository, libraries);
    const counts = await this.integrityRepository.countMissingUnder(roots.map(({ path }) => `${path}/`));
    return roots.map(({ kind, name, path }, idx) => ({ kind, name, path, missing: counts[idx] }));
  }

  private async isStopRequestedSince(startedAt: string): Promise<boolean> {
    const stop = await this.systemMetadataRepository.get(SystemMetadataKey.IntegrityCheckStop);
    return Boolean(stop && stop.requestedAt >= startedAt);
  }

  private async appendHistoryEntry(
    type: IntegrityReport,
    startedAt: string,
    outcome: IntegrityCheckHistoryEntry['outcome'],
    checked: number | null,
    encrypted?: number,
  ): Promise<void> {
    const summary = await this.integrityRepository.getIntegrityReportSummary();
    const entry: IntegrityCheckHistoryEntry = {
      type,
      startedAt,
      finishedAt: new Date().toISOString(),
      outcome,
      found: summary[type] ?? 0,
      checked,
      ...(encrypted !== undefined && { encrypted }),
    };

    const existing = await this.systemMetadataRepository.get(SystemMetadataKey.IntegrityCheckHistory);
    await this.systemMetadataRepository.set(SystemMetadataKey.IntegrityCheckHistory, {
      entries: [entry, ...(existing?.entries ?? [])].slice(0, INTEGRITY_HISTORY_KEPT),
    });
  }

  private async findEncryptedAssetIds(reports: { assetId: string; path: string }[]): Promise<Set<string>> {
    const encrypted = new Set<string>();
    if (reports.length === 0) {
      return encrypted;
    }

    const assets = await this.assetRepository.getByIds(reports.map(({ assetId }) => assetId));
    const currentPaths = new Map(assets.map((asset) => [asset.id, asset.originalPath]));

    for (const { assetId, path } of reports) {
      const currentOriginal = currentPaths.get(assetId);
      if (
        (await isLockedPath(path)) ||
        (currentOriginal && currentOriginal !== path && (await isLockedPath(currentOriginal)))
      ) {
        encrypted.add(assetId);
      }
    }

    return encrypted;
  }

  private async beginCheckRun(type: IntegrityReport): Promise<string> {
    const runId = this.cryptoRepository.randomUUID();
    await this.systemMetadataRepository.startIntegrityRun(type, {
      runId,
      startedAt: new Date().toISOString(),
      batches: null,
      done: 0,
    });
    return runId;
  }

  private async advanceCheckRun(
    type: IntegrityReport,
    runId: string | undefined,
    progress: { batches?: number; finished?: number },
  ): Promise<void> {
    if (!runId) {
      return;
    }

    const updated = await this.systemMetadataRepository.updateIntegrityRun(type, runId, progress);
    if (
      updated &&
      updated.batches !== null &&
      updated.done >= updated.batches &&
      (await this.systemMetadataRepository.completeIntegrityRun(type, runId, new Date()))
    ) {
      await this.appendHistoryEntry(type, updated.startedAt, 'completed', null);
    }
  }

  private createOriginalTrashMover() {
    return { move: (from: string, to: string) => moveFileWithin(this.storageRepository, from, to) };
  }

  private async enqueueUntrackedRefreshes(): Promise<void> {
    this.logger.log('Checking for out of date untracked file reports...');
    const stream = this.integrityRepository.streamIntegrityReportsWithAssetChecksum(IntegrityReport.UntrackedFile);

    let total = 0;
    for await (const items of batched(stream, JOBS_LIBRARY_PAGINATION_SIZE)) {
      await this.jobRepository.queue({ name: JobName.IntegrityUntrackedFilesRefresh, data: { items } });
      total += items.length;
      this.logger.log(`Queued report check of ${items.length} report(s) (${total} so far)`);
    }
  }

  private async enqueueMissingRefreshes(): Promise<void> {
    this.logger.log('Checking for out of date missing file reports...');
    const stream = this.integrityRepository.streamIntegrityReportsWithAssetChecksum(IntegrityReport.MissingFile);

    let total = 0;
    for await (const items of batched(stream, JOBS_LIBRARY_PAGINATION_SIZE)) {
      await this.jobRepository.queue({ name: JobName.IntegrityMissingFilesRefresh, data: { items } });
      total += items.length;
      this.logger.log(`Queued report check of ${items.length} report(s) (${total} so far)`);
    }
    this.logger.log('Refresh complete.');
  }

  private async enqueueChecksumRefreshes(): Promise<void> {
    this.logger.log('Checking for out of date checksum file reports...');
    const stream = this.integrityRepository.streamIntegrityReportsWithAssetChecksum(IntegrityReport.ChecksumFail);

    let total = 0;
    for await (const batch of batched(stream, JOBS_LIBRARY_PAGINATION_SIZE)) {
      await this.jobRepository.queue({
        name: JobName.IntegrityChecksumFilesRefresh,
        data: {
          items: batch.map(({ path, reportId, checksum, checksumAlgorithm }) => ({
            path,
            reportId,
            checksum: checksum?.toString('hex'),
            checksumAlgorithm,
          })),
        },
      });
      total += batch.length;
      this.logger.log(`Queued report check of ${batch.length} report(s) (${total} so far)`);
    }
    this.logger.log('Refresh complete.');
  }

  /**
   * Performs a single UTF-8 byte-ordered merge-join between managed storage roots on disk and
   * database-tracked paths (`COLLATE "C"`), discovering both untracked files and missing candidates in one pass.
   */
  private async executeUnifiedDiskScan({
    manual,
    skipExternalLibrariesSince,
  }: {
    manual?: boolean;
    skipExternalLibrariesSince?: string;
  }): Promise<JobStatus> {
    this.logger.log('Running unified disk scan for untracked and missing files...');
    const startedAt = new Date().toISOString();
    const untrackedRunId = await this.beginCheckRun(IntegrityReport.UntrackedFile);
    const missingRunId = await this.beginCheckRun(IntegrityReport.MissingFile);

    const managedRoots = [
      StorageFolder.EncodedVideo,
      StorageFolder.Library,
      StorageFolder.Thumbnails,
      StorageFolder.Upload,
    ].map((folder) => normalizeRootPath(StorageCore.getBaseFolder(folder)));
    const thumbsPrefix = `${normalizeRootPath(StorageCore.getBaseFolder(StorageFolder.Thumbnails))}/`;

    const unreachable = await unreachableRoots(this.storageRepository, []).catch(() => []);
    const unreachablePrefixes = unreachable.map((root) => `${normalizeRootPath(root.path)}/`);
    const reachableRoots = managedRoots.filter((root) => !unreachablePrefixes.includes(`${root}/`));

    const recentLibraryIds = skipExternalLibrariesSince
      ? await this.integrityRepository.getRecentlyScannedLibraryIds(new Date(skipExternalLibrariesSince))
      : new Set<string>();
    const supportedExtensions = new Set([
      ...mimeTypes.getSupportedFileExtensions().map((ext) => ext.toLowerCase()),
      ...Object.keys(mimeTypes.sidecar).map((ext) => ext.toLowerCase()),
    ]);

    let lastAliveAt = Date.now();
    const diskIterator = this.storageRepository
      .walkByteOrder(reachableRoots, {
        signal: executionSignal(),
        onDirectory: (directory, error) => {
          if (error) {
            this.logger.warn(`Could not read ${directory}, passing over it: ${error.code ?? error.message}`);
          } else if (Date.now() - lastAliveAt >= UNIFIED_SCAN_LIVENESS_MS) {
            lastAliveAt = Date.now();
            advanceExecutionProgress(1);
          }
        },
      })
      [Symbol.asyncIterator]();
    const dbIterator = this.integrityRepository.streamAssetPathsForUnifiedScan()[Symbol.asyncIterator]();

    const untrackedAssets: string[] = [];
    const untrackedFiles: string[] = [];
    const missingCandidates: IIntegrityMissingFilesJob['items'] = [];
    const resolvedReportIds: string[] = [];

    let untrackedBatches = 0;
    let missingBatches = 0;
    let steps = 0;
    let stopped = false;

    const flushResolved = async () => {
      if (resolvedReportIds.length > 0) {
        await this.integrityRepository.deleteByIds(resolvedReportIds.splice(0));
      }
    };

    const flushUntracked = async (type: 'asset' | 'asset_file', buffer: string[]) => {
      if (buffer.length === 0) {
        return;
      }
      await this.jobRepository.queue({
        name: JobName.IntegrityUntrackedFiles,
        data: {
          type,
          paths: buffer.splice(0),
          runId: untrackedRunId,
          ...(manual && { manual }),
        },
      });
      untrackedBatches++;
    };

    const flushMissing = async () => {
      if (missingCandidates.length === 0) {
        return;
      }
      await this.jobRepository.queue({
        name: JobName.IntegrityMissingFiles,
        data: {
          items: missingCandidates.splice(0),
          runId: missingRunId,
        },
      });
      missingBatches++;
    };

    try {
      let diskStep = await diskIterator.next();
      let dbStep = await dbIterator.next();

      while (!diskStep.done || !dbStep.done) {
        steps++;
        if (steps % UNIFIED_SCAN_PROGRESS_EVERY === 0) {
          advanceExecutionProgress(UNIFIED_SCAN_PROGRESS_EVERY);
          if (await this.isStopRequestedSince(startedAt)) {
            stopped = true;
            break;
          }
        }

        const order = diskStep.done
          ? 1
          : dbStep.done
            ? -1
            : Buffer.compare(Buffer.from(diskStep.value, 'utf8'), Buffer.from(dbStep.value.path, 'utf8'));

        if (order === 0) {
          const matchedPath = diskStep.value;
          while (!dbStep.done && dbStep.value.path === matchedPath) {
            if (dbStep.value.reportId) {
              resolvedReportIds.push(dbStep.value.reportId);
              if (resolvedReportIds.length >= RESOLVED_REPORT_BATCH_SIZE) {
                await flushResolved();
              }
            }
            dbStep = await dbIterator.next();
          }
          diskStep = await diskIterator.next();
        } else if (order < 0) {
          const filePath = diskStep.value;
          if (supportedExtensions.has(extname(filePath).toLowerCase())) {
            if (filePath.startsWith(thumbsPrefix)) {
              untrackedFiles.push(filePath);
              if (untrackedFiles.length >= JOBS_LIBRARY_PAGINATION_SIZE) {
                await flushUntracked('asset_file', untrackedFiles);
              }
            } else {
              untrackedAssets.push(filePath);
              if (untrackedAssets.length >= JOBS_LIBRARY_PAGINATION_SIZE) {
                await flushUntracked('asset', untrackedAssets);
              }
            }
          }
          diskStep = await diskIterator.next();
        } else {
          const row = dbStep.value;
          const underUnreachable = unreachablePrefixes.some((prefix) => row.path.startsWith(prefix));
          const skipExternal = !row.reportId && Boolean(row.libraryId) && recentLibraryIds.has(row.libraryId!);
          if (!underUnreachable && !skipExternal) {
            missingCandidates.push(
              row.assetId
                ? { path: row.path, reportId: row.reportId, assetId: row.assetId, fileAssetId: null }
                : { path: row.path, reportId: row.reportId, assetId: null, fileAssetId: row.fileAssetId },
            );
            if (missingCandidates.length >= JOBS_LIBRARY_PAGINATION_SIZE) {
              await flushMissing();
            }
          }
          dbStep = await dbIterator.next();
        }
      }
    } catch (error) {
      await Promise.allSettled([
        this.systemMetadataRepository.clearIntegrityRun(IntegrityReport.UntrackedFile, untrackedRunId),
        this.systemMetadataRepository.clearIntegrityRun(IntegrityReport.MissingFile, missingRunId),
      ]);
      throw error;
    } finally {
      await Promise.allSettled([diskIterator.return?.(undefined), dbIterator.return?.(undefined)]);
    }

    await flushResolved();

    if (stopped) {
      await this.systemMetadataRepository.clearIntegrityRun(IntegrityReport.UntrackedFile, untrackedRunId);
      await this.systemMetadataRepository.clearIntegrityRun(IntegrityReport.MissingFile, missingRunId);
      this.logger.log('Unified disk scan stopped by an administrator.');
      return JobStatus.Success;
    }

    await flushUntracked('asset', untrackedAssets);
    await flushUntracked('asset_file', untrackedFiles);
    await flushMissing();

    await this.advanceCheckRun(IntegrityReport.UntrackedFile, untrackedRunId, { batches: untrackedBatches });
    await this.advanceCheckRun(IntegrityReport.MissingFile, missingRunId, { batches: missingBatches });
    this.logger.log(
      `Unified disk scan finished: queued ${untrackedBatches} untracked batch(es) and ${missingBatches} missing candidate batch(es).`,
    );
    return JobStatus.Success;
  }

  private async evaluateUntrackedBatch({
    paths,
    manual,
  }: Omit<IIntegrityUntrackedFilesJob, 'runId'>): Promise<JobStatus> {
    this.logger.log(`Processing batch of ${paths.length} files to check if they are untracked.`);

    const remaining = new Set<string>(paths);
    for (const { path } of await this.integrityRepository.getTrackedPaths(paths)) {
      remaining.delete(path);
    }

    if (remaining.size > 0) {
      const placed: string[] = [];
      await this.eventRepository.emit('IntegrityUntrackedFound', { paths: [...remaining], placed, manual });
      for (const path of placed) {
        remaining.delete(path);
      }
      await this.integrityRepository.deleteUntrackedByPaths(placed);
    }

    if (remaining.size > 0) {
      await this.integrityRepository.create(
        [...remaining].map((path) => ({
          type: IntegrityReport.UntrackedFile,
          path,
        })),
      );
    }

    this.logger.log(`Processed ${paths.length} and found ${remaining.size} untracked file(s).`);
    return JobStatus.Success;
  }

  private async probePathExists(filePath: string): Promise<boolean | undefined> {
    try {
      await this.storageRepository.stat(filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return false;
      }
      this.logger.warn(`Could not check ${filePath}: ${code ?? error}`);
      return undefined;
    }
  }

  private async evaluateMissingBatch({ items }: Omit<IIntegrityMissingFilesJob, 'runId'>): Promise<JobStatus> {
    this.logger.log(`Processing batch of ${items.length} files to check if they are missing.`);

    // Cache directory listings per folder to avoid redundant stat calls on healthy files;
    // any entry absent from a listing (or symlinked) falls back to direct stat verification.
    const directoryCache = new Map<string, Promise<Set<string> | void>>();
    const readDirectoryNames = (folder: string): Promise<Set<string> | void> => {
      let pending = directoryCache.get(folder);
      if (!pending) {
        pending = (async () => {
          const names = new Set<string>();
          for (const entry of await this.storageRepository.readdirWithTypes(folder)) {
            if (!entry.isSymbolicLink()) {
              names.add(entry.name);
            }
          }
          return names;
        })().catch(() => {});
        directoryCache.set(folder, pending);
      }
      return pending;
    };

    const presence = await mapBounded(items, STAT_CONCURRENCY, async ({ path }) =>
      (await readDirectoryNames(dirname(path)))?.has(basename(path)) ? true : this.probePathExists(path),
    );

    const outdatedReportIds: string[] = [];
    const newMissingReports = [];
    for (const [idx, { reportId, path, assetId, fileAssetId }] of items.entries()) {
      if (presence[idx] === false) {
        newMissingReports.push({ type: IntegrityReport.MissingFile, path, assetId, fileAssetId });
      } else if (presence[idx] && reportId) {
        outdatedReportIds.push(reportId);
      }
    }

    if (outdatedReportIds.length > 0) {
      await this.integrityRepository.deleteByIds(outdatedReportIds);
    }
    if (newMissingReports.length > 0) {
      await this.integrityRepository.create(newMissingReports);
      await this.fixReported(
        IntegrityReport.MissingFile,
        newMissingReports.flatMap(({ assetId }) => (assetId ? [assetId] : [])),
      );
    }

    this.logger.log(`Processed ${items.length} and found ${newMissingReports.length} missing file(s).`);
    return JobStatus.Success;
  }

  /**
   * FL-2458: hand the photos a check reported to the fix, which looks for their original among the files Frameleaf
   * knows first. Each photo once: the fix records a finding, and one with a finding is not handed over again, so
   * photos an older version reported go too. A file on a drive that is not there may be fine.
   */
  private async fixReported(
    type: IntegrityReport.MissingFile | IntegrityReport.ChecksumFail,
    assetIds?: string[],
  ): Promise<void> {
    const { libraryCare } = await this.getConfig({ withCache: true });
    if (!libraryCare.putBackFoundFiles || assetIds?.length === 0) {
      return;
    }
    let cursor: string | undefined;
    for (;;) {
      const page = await this.integrityRepository.getReportedWithoutFinding(type, {
        assetIds,
        cursor,
        limit: FIX_REPORTED_PAGE_SIZE,
      });
      if (page.length === 0) {
        return;
      }
      const away = await unreachableRoots(this.storageRepository, []);
      const reachable = page.filter(({ originalPath }) => !away.some((root) => isPathWithin(root.path, originalPath)));
      if (reachable.length > 0) {
        await this.jobRepository.queueAll(
          reachable.map(({ id }) => ({ name: JobName.MediaHealthFixAsset, data: { id, from: 'check' } })),
        );
      }
      cursor = page.at(-1)!.id;
    }
  }

  private async verifyAssetChecksum(
    originalPath: string,
    expectedChecksum: Buffer<ArrayBufferLike>,
    checksumAlgorithm: string | null,
    assetId: string,
    reportId: string | null,
  ) {
    if (!createChecksumHasher(checksumAlgorithm)) {
      return 'unverifiable' as const;
    }
    if (await isLockedPath(originalPath)) {
      return 'encrypted' as const;
    }

    const sha1Hasher = createHash('sha1');
    const sha256Hasher = createHash('sha256');
    let sizeInBytes = 0;
    let actualSha256: string | null = null;
    let sha1Digest: Buffer | undefined;
    let sha256Digest: Buffer | undefined;
    let outcome: 'passed' | 'mismatched' | 'missing' | 'unreadable';

    try {
      await pipeline(
        [
          this.storageRepository.createPlainReadStream(originalPath),
          new Writable({
            write(chunk, _encoding, callback) {
              sha1Hasher.update(chunk);
              sha256Hasher.update(chunk);
              sizeInBytes += chunk.length;
              advanceExecutionProgress(chunk.length);
              callback();
            },
          }),
        ],
        { signal: executionSignal() },
      );

      sha1Digest = sha1Hasher.digest();
      sha256Digest = sha256Hasher.digest();
      actualSha256 = sha256Digest.toString('hex');
      const comparedDigest = checksumAlgorithm === ChecksumAlgorithm.sha256File ? sha256Digest : sha1Digest;
      outcome = expectedChecksum.equals(comparedDigest) ? 'passed' : 'mismatched';
    } catch (error) {
      executionSignal()?.throwIfAborted();
      outcome = (error as { code?: string }).code === 'ENOENT' ? 'missing' : 'unreadable';
      if (outcome === 'unreadable') {
        this.logger.warn(`Failed to process a file: ${error}`);
      }
    }

    const recorded = await this.integrityRepository.recordVerification({
      assetId,
      originalPath,
      expectedChecksum,
      checksumAlgorithm,
      actualSha256,
      result: outcome,
    });
    if (!recorded) {
      return outcome;
    }

    if (outcome === 'passed') {
      await this.forkSchemaRepository.recordAssetChecksums({
        assetId,
        sha1: sha1Digest!,
        sha256: sha256Digest!,
        sizeInBytes,
        path: originalPath,
        source: 'integrity',
      });

      if (
        checksumAlgorithm === ChecksumAlgorithm.sha1File &&
        (await this.forkSchemaRepository.promoteToSha256({ assetId, sha1: sha1Digest!, sha256: sha256Digest! }))
      ) {
        await this.integrityRepository.recordVerification({
          assetId,
          originalPath,
          expectedChecksum: sha256Digest!,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
          actualSha256,
          result: 'passed',
        });
      }
    }

    if (outcome === 'passed' || outcome === 'missing') {
      if (reportId) {
        await this.integrityRepository.deleteById(reportId);
      }
      return outcome;
    }

    if (outcome === 'unreadable') {
      return outcome;
    }

    await this.integrityRepository.create({ path: originalPath, type: IntegrityReport.ChecksumFail, assetId });
    return outcome;
  }
}
