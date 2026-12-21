import {
  addAssetsToAlbum,
  type AssetBulkUploadCheckItem,
  type AssetBulkUploadCheckResult,
  type AssetMediaResponseDto,
  AssetMediaStatus,
  AssetRejectReason,
  AssetUploadAction,
  AssetVisibility,
  attachAssetCompanions,
  attachAssetUploadSidecar,
  cancelResumableUpload,
  checkBulkUpload,
  createAlbum,
  defaults,
  getAllAlbums,
  getSupportedMediaTypes,
  getUploadLimits,
  lockAssets,
  Permission,
  ResumableUploadError,
  type ResumableUploadInput,
  type ResumableUploadLimits,
  resumeResumableUpload,
  startResumableUpload,
} from '@frameleaf/sdk';
import byteSize from 'byte-size';
import { type Matcher, watch as watchFs } from 'chokidar';
import { MultiBar, Presets, SingleBar } from 'cli-progress';
import { chunk } from 'lodash-es';
import micromatch from 'micromatch';
import { once } from 'node:events';
import { createReadStream, readdirSync, type Stats, statSync } from 'node:fs';
import { open, readFile, stat, unlink } from 'node:fs/promises';
import path, { basename } from 'node:path';
import { Queue } from 'src/queue.js';
import { UploadState, uploadStateKey } from 'src/upload-state.js';
import { authenticate, type BaseOptions, Batcher, crawl, hashFile, requirePermissions, s, sha256 } from 'src/utils.js';

const WATCH_DEFAULT_BATCH_SIZE = 100;
const WATCH_DEFAULT_DEBOUNCE_MS = 10_000;
const WATCH_DEFAULT_STABLE_MS = 5000;
const BULK_CHECK_ITEM_LIMIT = 5000;
const CONFIRM_DUPLICATE_BATCH_LIMIT = 2500;
const LOCK_BATCH_LIMIT = 100;
const MAX_ALBUM_ADD_BATCH = 65_000;

const DELETED_BY_OWNER = 'deleted' as const;

type BulkCheckResults = Array<AssetBulkUploadCheckResult & { id: string }>;

type TrackedAsset = {
  id: string;
  filepath: string;
  duplicate?: true;
  isTrashed?: true;
};

type TransferCapabilities = {
  limits?: ResumableUploadLimits;
  state?: UploadState;
  imageExtensions?: Set<string>;
};

export interface UploadOptionsDto {
  recursive?: boolean;
  ignore?: string;
  dryRun?: boolean;
  skipHash?: boolean;
  delete?: boolean;
  deleteDuplicates?: boolean;
  album?: boolean;
  albumName?: string;
  visibility?: AssetVisibility;
  includeHidden?: boolean;
  concurrency: number;
  progress?: boolean;
  watch?: boolean;
  jsonOutput?: boolean;
  /** When `false` (`--no-resume`), restarts interrupted uploads from byte zero. */
  resume?: boolean;
}

class StreamingUploadFile extends File {
  constructor(
    private readonly filepath: string,
    private readonly fileSize: number,
  ) {
    super([], basename(filepath));
  }

  override get size(): number {
    return this.fileSize;
  }

  override stream(): any {
    return createReadStream(this.filepath);
  }
}

const sessionNotices = {
  announcedOneShotFallback: false,
};

async function collectFileStats(
  files: string[],
  concurrency: number,
): Promise<{ statsMap: Map<string, Stats>; totalSize: number }> {
  const statsMap = new Map<string, Stats>();
  let totalSize = 0;

  for (const batch of chunk(files, concurrency)) {
    const batchStats = await Promise.all(batch.map((filepath) => stat(filepath)));
    for (const [index, filepath] of batch.entries()) {
      const entryStats = batchStats[index];
      statsMap.set(filepath, entryStats);
      totalSize += entryStats.size;
    }
  }

  return { statsMap, totalSize };
}

async function scanUploadPaths(pathsToCrawl: string[], options: UploadOptionsDto): Promise<string[]> {
  const { image, video } = await getSupportedMediaTypes();
  console.log('Crawling for assets...');
  return crawl({
    pathsToCrawl,
    recursive: options.recursive,
    exclusionPattern: options.ignore,
    includeHidden: options.includeHidden,
    extensions: [...image, ...video],
  });
}

async function processUploadBatch(files: string[], options: UploadOptionsDto): Promise<void> {
  const digestCache = new Map<string, string>();
  const { newFiles, duplicates } = await checkForDuplicates(files, options, digestCache);
  const newAssets = await uploadFiles(newFiles, options, digestCache);

  if (options.jsonOutput) {
    console.log(JSON.stringify({ newFiles, duplicates, newAssets }, undefined, 4));
  }

  await updateAlbums([...newAssets, ...duplicates], options);
  await deleteFiles(newAssets, duplicates, options);
}

export const startWatch = async (
  paths: string[],
  options: UploadOptionsDto,
  {
    batchSize = WATCH_DEFAULT_BATCH_SIZE,
    debounceTimeMs = WATCH_DEFAULT_DEBOUNCE_MS,
    stableMs = WATCH_DEFAULT_STABLE_MS,
  }: { batchSize?: number; debounceTimeMs?: number; stableMs?: number } = {},
) => {
  const { image, video } = await getSupportedMediaTypes();
  const allowedExtensions = new Set([...image, ...video]);

  const ignoredMatchers: Matcher[] = [];
  if (options.ignore) {
    const pattern = `**/${options.ignore}`;
    ignoredMatchers.push((candidatePath) => micromatch.contains(candidatePath, pattern));
  }

  const batcher = new Batcher<string>({
    batchSize,
    debounceTimeMs,
    onBatch: async (queuedPaths: string[]) => {
      await processUploadBatch([...new Set(queuedPaths)], options);
    },
  });

  const handleFileEvent = (filepath: string, entryStats?: Stats) => {
    if (entryStats?.isDirectory()) {
      return;
    }
    const ext = `.${filepath.slice(filepath.lastIndexOf('.') + 1).toLowerCase()}`;
    if (!allowedExtensions.has(ext)) {
      return;
    }

    if (!options.progress) {
      console.log(`Change detected: ${filepath}`);
    }
    batcher.add(filepath);
  };

  const watcher = watchFs(paths, {
    ignoreInitial: true,
    ignored: ignoredMatchers,
    alwaysStat: true,
    awaitWriteFinish: {
      stabilityThreshold: stableMs,
      pollInterval: Math.min(500, stableMs),
    },
    depth: options.recursive ? undefined : 0,
    persistent: true,
  })
    .on('add', handleFileEvent)
    .on('change', handleFileEvent)
    .on('error', (error) => console.error(`Watcher error: ${error}`));

  const stop = async () => {
    process.off('SIGINT', onInterrupt);
    await watcher.close();
  };

  const onInterrupt = async () => {
    console.log('Exiting...');
    await stop();
    process.exit();
  };

  process.on('SIGINT', onInterrupt);
  try {
    await once(watcher, 'ready');
  } catch (error) {
    await stop();
    throw error;
  }

  return stop;
};

export const upload = async (paths: string[], baseOptions: BaseOptions, options: UploadOptionsDto): Promise<void> => {
  await authenticate(baseOptions);
  await requirePermissions([Permission.AssetUpload]);

  const initialFiles = await scanUploadPaths(paths, options);
  if (initialFiles.length === 0) {
    if (options.watch) {
      console.log('No files found initially.');
    } else {
      console.log('No files found, exiting');
      return;
    }
  }

  if (options.watch) {
    await startWatch(paths, options);
    console.log('Watching for changes...');
  }

  await processUploadBatch(initialFiles, options);
};

function resolveDuplicateMatches(results: BulkCheckResults): Map<string, TrackedAsset> {
  const matches = new Map<string, TrackedAsset>();
  for (const { id: filepath, assetId, action, reason, isTrashed } of results) {
    if (action === AssetUploadAction.Accept || reason !== AssetRejectReason.Duplicate || !assetId) {
      continue;
    }
    const prior = matches.get(filepath);
    if (!prior || (prior.isTrashed && !isTrashed)) {
      matches.set(filepath, { id: assetId, filepath, ...(isTrashed && { isTrashed }) });
    }
  }
  return matches;
}

async function lockExistingMatches(results: BulkCheckResults): Promise<Map<string, unknown>> {
  const assetToFiles = new Map<string, Set<string>>();
  for (const { id: filepath, assetId, action, reason, isTrashed } of results) {
    if (action === AssetUploadAction.Accept || reason !== AssetRejectReason.Duplicate || !assetId || isTrashed) {
      continue;
    }
    let linked = assetToFiles.get(assetId);
    if (!linked) {
      linked = new Set();
      assetToFiles.set(assetId, linked);
    }
    linked.add(filepath);
  }

  const failures = new Map<string, unknown>();
  for (const assetIdBatch of chunk(assetToFiles.keys().toArray(), LOCK_BATCH_LIMIT)) {
    try {
      await lockAssets({ bulkIdsDto: { ids: assetIdBatch } });
    } catch {
      for (const assetId of assetIdBatch) {
        try {
          await lockAssets({ bulkIdsDto: { ids: [assetId] } });
        } catch (error) {
          for (const filepath of assetToFiles.get(assetId) ?? []) {
            failures.set(filepath, error);
          }
        }
      }
    }
  }

  return failures;
}

/** Hashes files and checks server duplicates; populates `hashes` with SHA-256 hex digests for reuse. */
export const checkForDuplicates = async (
  files: string[],
  { concurrency, dryRun, skipHash, progress, visibility, watch }: UploadOptionsDto,
  hashes = new Map<string, string>(),
) => {
  if (skipHash) {
    console.log('Skipping hash check, assuming all files are new');
    return { newFiles: files, duplicates: [] as TrackedAsset[] };
  }

  let multiBar: MultiBar | undefined;
  const onInterrupt = () => {
    multiBar?.stop();
    process.exit(0);
  };

  const { statsMap, totalSize } = await collectFileStats(files, concurrency);

  try {
    if (progress) {
      multiBar = new MultiBar(
        {
          format: '{message} | {bar} | {percentage}% | ETA: {eta_formatted} | {value}/{total}',
          formatValue: (value: number, _options, type) =>
            type === 'percentage' ? value.toString() : byteSize(value).toString(),
          etaBuffer: 100,
        },
        Presets.shades_classic,
      );
      process.once('SIGINT', onInterrupt);
    } else {
      console.log(`Received ${files.length} files (${byteSize(totalSize)}), hashing...`);
    }

    const hashBar = multiBar?.create(totalSize, 0, { message: 'Hashing files          ' });
    const checkBar = multiBar?.create(totalSize, 0, { message: 'Checking for duplicates' });

    const newFiles: string[] = [];
    const duplicates: TrackedAsset[] = [];
    let deletedCount = 0;
    let unnamedCount = 0;
    const lockFailures = new Map<string, unknown>();

    const checkQueue = new Queue<AssetBulkUploadCheckItem[], void>(
      async (items: AssetBulkUploadCheckItem[]) => {
        const response = await checkBulkUpload({ assetBulkUploadCheckDto: { assets: items } });
        const results = response.results as BulkCheckResults;

        const checkedPaths = new Set(results.map(({ id }) => id));
        const matches = resolveDuplicateMatches(results);
        const rejectedReasons = new Map(
          results
            .filter(
              ({ action, reason }) =>
                action !== AssetUploadAction.Accept && reason !== AssetRejectReason.UnsupportedFormat,
            )
            .map(({ id, deletedByOwner }) => [id, deletedByOwner]),
        );

        const isLockedUpload = visibility === AssetVisibility.Locked;
        const failedLocks = isLockedUpload && !dryRun ? await lockExistingMatches(results) : new Map<string, unknown>();

        let processedBytes = 0;
        for (const filepath of checkedPaths) {
          const duplicate = matches.get(filepath);
          if (failedLocks.has(filepath)) {
            lockFailures.set(filepath, failedLocks.get(filepath));
          } else if (duplicate) {
            duplicates.push(duplicate);
          } else if (!rejectedReasons.has(filepath) || (isLockedUpload && !rejectedReasons.get(filepath))) {
            newFiles.push(filepath);
          } else if (rejectedReasons.get(filepath)) {
            deletedCount++;
          } else {
            unnamedCount++;
          }

          processedBytes += statsMap.get(filepath)?.size ?? 0;
        }

        checkBar?.increment(processedBytes);
      },
      { concurrency, retry: 3 },
    );

    let pendingChecks: AssetBulkUploadCheckItem[] = [];

    const hashQueue = new Queue<string, void>(
      async (filepath: string) => {
        const entryStats = statsMap.get(filepath);
        if (!entryStats) {
          throw new Error(`Stats not found for ${filepath}`);
        }

        // Submit both SHA-256 and SHA-1 digests so duplicate checks match both modern and legacy rows.
        const digests = await hashFile(filepath);
        hashes.set(filepath, digests.sha256);

        pendingChecks.push({ id: filepath, checksum: digests.sha256 }, { id: filepath, checksum: digests.sha1 });
        if (pendingChecks.length >= BULK_CHECK_ITEM_LIMIT) {
          const batch = pendingChecks;
          pendingChecks = [];
          void checkQueue.push(batch);
        }

        hashBar?.increment(entryStats.size);
      },
      { concurrency, retry: 3 },
    );

    for (const filepath of files) {
      void hashQueue.push(filepath);
    }

    await hashQueue.drained();

    if (pendingChecks.length > 0) {
      void checkQueue.push(pendingChecks);
    }

    await checkQueue.drained();

    multiBar?.stop();
    multiBar = undefined;

    console.log(`Found ${newFiles.length} new files and ${duplicates.length} duplicate${s(duplicates.length)}`);
    if (deletedCount > 0) {
      console.log(`Skipped ${deletedCount} file${s(deletedCount)} deleted in Frameleaf`);
    }
    if (unnamedCount > 0) {
      console.log(`Skipped ${unnamedCount} file${s(unnamedCount)} the server has but does not show here`);
    }

    const failedHashes = hashQueue.tasks.filter((task) => task.status === 'failed');
    if (failedHashes.length > 0) {
      console.log(`Failed to verify ${failedHashes.length} file${s(failedHashes.length)}:`);
      for (const task of failedHashes) {
        console.log(`- ${task.data} - ${task.error}`);
      }
    }

    const failedChecks = checkQueue.tasks.filter((task) => task.status === 'failed');
    if (failedChecks.length > 0) {
      const affectedFiles = new Set(failedChecks.flatMap((task) => task.data.map(({ id }) => id)));
      console.log(`Failed to check ${affectedFiles.size} file${s(affectedFiles.size)} for duplicates:`);
      for (const task of failedChecks) {
        for (const filepath of new Set(task.data.map(({ id }) => id))) {
          console.log(`- ${filepath} - ${task.error}`);
        }
      }
    }

    if (lockFailures.size > 0) {
      console.log(`Failed to move ${lockFailures.size} existing item${s(lockFailures.size)} to Locked:`);
      for (const [filepath, error] of lockFailures) {
        console.log(`- ${filepath} - ${error}`);
      }
    }

    if (!watch && (failedHashes.length > 0 || failedChecks.length > 0 || lockFailures.size > 0)) {
      process.exitCode = 1;
    }

    return { newFiles, duplicates };
  } finally {
    process.off('SIGINT', onInterrupt);
    multiBar?.stop();
  }
};

async function probeTransferCapabilities(options: UploadOptionsDto): Promise<TransferCapabilities> {
  if (options.dryRun) {
    return {};
  }

  const { baseUrl, headers } = defaults;
  let limits: ResumableUploadLimits | undefined;
  try {
    limits = (await getUploadLimits({ baseUrl, headers: headers as Record<string, string> })) ?? undefined;
  } catch {
    // Fall back to multipart upload; any real server error surfaces on the upload request.
  }

  if (!limits) {
    if (!sessionNotices.announcedOneShotFallback) {
      sessionNotices.announcedOneShotFallback = true;
      console.log('This server takes each file in one piece, so an interrupted file starts again from the beginning.');
    }
    return {};
  }

  const { image } = await getSupportedMediaTypes();
  return {
    limits,
    state: new UploadState(),
    imageExtensions: new Set(image),
  };
}

const isDeletedByOwnerError = (error: unknown): boolean =>
  error instanceof ResumableUploadError && error.reason === 'deleted_by_owner';

const isTooManyIncompleteError = (error: unknown): boolean =>
  error instanceof ResumableUploadError && error.status === 429 && error.message.startsWith('create:');

function inferMediaContentType(filepath: string, isImage: boolean): string {
  const subtype = path
    .extname(filepath)
    .slice(1)
    .toLowerCase()
    .replaceAll(/[^\da-z.+-]/g, '');
  return `${isImage ? 'image' : 'video'}/${subtype || 'octet-stream'}`;
}

async function uploadMultipart(
  filepath: string,
  entryStats: Stats,
  { visibility }: UploadOptionsDto,
): Promise<AssetMediaResponseDto | typeof DELETED_BY_OWNER> {
  const { baseUrl, headers } = defaults;
  const modifiedIso = entryStats.mtime.toISOString();

  const formData = new FormData();
  formData.append('fileCreatedAt', modifiedIso);
  formData.append('fileModifiedAt', modifiedIso);
  formData.append('fileSize', String(entryStats.size));
  formData.append('isFavorite', 'false');
  formData.append('assetData', new StreamingUploadFile(filepath, entryStats.size));
  if (visibility) {
    formData.append('visibility', visibility);
  }

  const sidecarPath = findSidecar(filepath);
  if (sidecarPath) {
    try {
      const sidecarStats = await stat(sidecarPath);
      formData.append('sidecarData', new StreamingUploadFile(sidecarPath, sidecarStats.size));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  const response = await fetch(`${baseUrl}/assets`, {
    method: 'post',
    redirect: 'error',
    headers: headers as Record<string, string>,
    body: formData,
    // eslint-disable-next-line unicorn/no-null
    window: null,
  });

  if (response.status !== 200 && response.status !== 201) {
    const bodyText = await response.text();
    if (response.status === 409 && bodyText.includes('deleted_by_owner')) {
      return DELETED_BY_OWNER;
    }
    throw new Error(bodyText);
  }

  return response.json() as Promise<AssetMediaResponseDto>;
}

async function uploadSingleFile(
  filepath: string,
  entryStats: Stats,
  options: UploadOptionsDto,
  transfer: TransferCapabilities,
  knownSha256?: string,
  onCommitted?: (bytes: number) => void,
): Promise<AssetMediaResponseDto | typeof DELETED_BY_OWNER> {
  if (!transfer.limits || !transfer.state) {
    return uploadMultipart(filepath, entryStats, options);
  }

  const { baseUrl, headers } = defaults;
  const requestHeaders = headers as Record<string, string>;
  const uploadState = transfer.state;
  const digest = knownSha256 ?? (await sha256(filepath, 'hex'));
  const stateKey = uploadStateKey(baseUrl, filepath, entryStats.size, entryStats.mtimeMs, digest);
  const modifiedIso = entryStats.mtime.toISOString();
  const sidecarPath = findSidecar(filepath);
  const fileHandle = await open(filepath, 'r');

  const extension = path.extname(filepath).toLowerCase();
  const isImage = Boolean(transfer.imageExtensions?.has(extension));
  const uploadInput: ResumableUploadInput = {
    baseUrl,
    headers: requestHeaders,
    size: entryStats.size,
    sha256: digest,
    contentType: inferMediaContentType(filepath, isImage),
    metadata: {
      filename: basename(filepath),
      fileCreatedAt: modifiedIso,
      fileModifiedAt: modifiedIso,
      isFavorite: false,
      ...(options.visibility && { visibility: options.visibility }),
    },
    readChunk: async (offset, length) => {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await fileHandle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    },
    onResource: async (resourceUrl) => {
      if (sidecarPath) {
        try {
          const sidecarData = new Blob([await readFile(sidecarPath)]);
          const uploadId = resourceUrl.slice(resourceUrl.lastIndexOf('/') + 1);
          await attachAssetUploadSidecar({ id: uploadId, body: { sidecarData } });
        } catch (error) {
          try {
            await cancelResumableUpload(resourceUrl, { baseUrl, headers: requestHeaders });
          } catch {
            // Unfinished upload sessions expire server-side.
          }
          throw error;
        }
      }
      uploadState.set(stateKey, resourceUrl);
    },
    onProgress: (bytes) => {
      uploadState.touch(stateKey);
      onCommitted?.(bytes);
    },
  };

  try {
    const savedResourceUrl = options.resume === false ? undefined : uploadState.get(stateKey);
    let completed;

    if (savedResourceUrl) {
      try {
        completed = await resumeResumableUpload(savedResourceUrl, uploadInput);
      } catch (error) {
        if (!(error instanceof ResumableUploadError) || error.reason !== 'unavailable') {
          throw error;
        }
        uploadState.delete(stateKey);
        completed = await startResumableUpload(uploadInput);
      }
    } else {
      completed = await startResumableUpload(uploadInput);
    }

    uploadState.delete(stateKey);
    return { id: completed.id, status: completed.status as AssetMediaStatus };
  } catch (error) {
    if (isDeletedByOwnerError(error)) {
      uploadState.delete(stateKey);
      return DELETED_BY_OWNER;
    }
    if (isTooManyIncompleteError(error)) {
      uploadState.delete(stateKey);
      return uploadMultipart(filepath, entryStats, options);
    }
    throw error;
  } finally {
    await fileHandle.close();
  }
}

export const uploadFiles = async (
  files: string[],
  options: UploadOptionsDto,
  hashes = new Map<string, string>(),
): Promise<TrackedAsset[]> => {
  const { dryRun, concurrency, progress } = options;
  if (files.length === 0) {
    console.log('All assets were already uploaded, nothing to do.');
    return [];
  }

  const { statsMap, totalSize } = await collectFileStats(files, concurrency);

  if (dryRun) {
    console.log(`Would have uploaded ${files.length} asset${s(files.length)} (${byteSize(totalSize)})`);
    return files.map((filepath) => ({ id: '', filepath }));
  }

  let progressBar: SingleBar | undefined;
  if (progress) {
    progressBar = new SingleBar(
      {
        format: 'Uploading assets | {bar} | {percentage}% | ETA: {eta_formatted} | {value_formatted}/{total_formatted}',
      },
      Presets.shades_classic,
    );
  } else {
    console.log(`Uploading ${files.length} asset${s(files.length)} (${byteSize(totalSize)})`);
  }

  progressBar?.start(totalSize, 0);
  progressBar?.update({ value_formatted: 0, total_formatted: byteSize(totalSize) });

  let duplicateCount = 0;
  let duplicateSize = 0;
  let successCount = 0;
  let successSize = 0;
  let deletedCount = 0;

  const inFlightBytes = new Map<string, number>();
  const refreshProgress = () => {
    let committed = successSize + duplicateSize;
    for (const bytes of inFlightBytes.values()) {
      committed += bytes;
    }
    progressBar?.update(committed, { value_formatted: byteSize(committed) });
  };

  const transfer = await probeTransferCapabilities(options);
  const uploadedAssets: TrackedAsset[] = [];

  const uploadQueue = new Queue<string, AssetMediaResponseDto | typeof DELETED_BY_OWNER>(
    async (filepath: string) => {
      const entryStats = statsMap.get(filepath);
      if (!entryStats) {
        throw new Error(`Stats not found for ${filepath}`);
      }

      let result: AssetMediaResponseDto | typeof DELETED_BY_OWNER;
      try {
        result = await uploadSingleFile(filepath, entryStats, options, transfer, hashes.get(filepath), (bytes) => {
          inFlightBytes.set(filepath, bytes);
          refreshProgress();
        });
      } finally {
        inFlightBytes.delete(filepath);
      }

      if (result === DELETED_BY_OWNER) {
        deletedCount++;
        refreshProgress();
        return result;
      }

      if (options.visibility !== AssetVisibility.Locked) {
        await attachAdjustmentDataBestEffort(result.id, filepath);
      }

      const isDuplicate = result.status === AssetMediaStatus.Duplicate;
      uploadedAssets.push({
        id: result.id,
        filepath,
        ...(isDuplicate && { duplicate: isDuplicate }),
      });

      if (isDuplicate) {
        duplicateCount++;
        duplicateSize += entryStats.size ?? 0;
      } else {
        successCount++;
        successSize += entryStats.size ?? 0;
      }

      refreshProgress();
      return result;
    },
    { concurrency, retry: 3 },
  );

  for (const filepath of files) {
    void uploadQueue.push(filepath);
  }

  await uploadQueue.drained();
  progressBar?.stop();

  console.log(`Successfully uploaded ${successCount} new asset${s(successCount)} (${byteSize(successSize)})`);
  if (duplicateCount > 0) {
    console.log(`Skipped ${duplicateCount} duplicate asset${s(duplicateCount)} (${byteSize(duplicateSize)})`);
  }
  if (deletedCount > 0) {
    console.log(`Skipped ${deletedCount} file${s(deletedCount)} deleted in Frameleaf`);
  }

  const failedUploads = uploadQueue.tasks.filter((task) => task.status === 'failed');
  if (failedUploads.length > 0) {
    console.log(`Failed to upload ${failedUploads.length} asset${s(failedUploads.length)}:`);
    for (const task of failedUploads) {
      console.log(`- ${task.data} - ${task.error}`);
    }
    if (!options.watch) {
      process.exitCode = 1;
    }
  }

  return uploadedAssets;
};

const isVideoFilename = (filename: string) => /\.(mov|mp4|m4v)$/i.test(filename);

/**
 * Locates an Apple Photos adjustment sidecar (`.AAE`/`.aae`) belonging to `filepath`,
 * preferring the edited `IMG_E####` file when present and the still image of a Live Photo pair.
 */
export const findAdjustmentData = (filepath: string): string | undefined => {
  const { dir, name } = path.parse(filepath);
  const editedMatch = /^(img)_e(\d+)$/i.exec(name);
  const stem = editedMatch ? `${editedMatch[1]}_${editedMatch[2]}` : name;

  const candidate = [`${stem}.AAE`, `${stem}.aae`]
    .map((filename) => path.join(dir, filename))
    .find((candidatePath) => {
      try {
        return statSync(candidatePath).isFile();
      } catch {
        return false;
      }
    });

  if (!candidate) {
    return undefined;
  }

  const siblings = readdirSync(dir).filter((entry) => entry !== basename(filepath));
  const originalMatch = /^(img)_(\d+)$/i.exec(name);
  const editedSiblingPattern =
    originalMatch && new RegExp(String.raw`^${originalMatch[1]}_e${originalMatch[2]}\.`, 'i');
  if (editedSiblingPattern && siblings.some((entry) => editedSiblingPattern.test(entry))) {
    return undefined;
  }

  const hasStillSibling = siblings.some(
    (entry) =>
      path.parse(entry).name.toLowerCase() === name.toLowerCase() &&
      !/\.(aae|xmp)$/i.test(entry) &&
      !isVideoFilename(entry),
  );
  return isVideoFilename(filepath) && hasStillSibling ? undefined : candidate;
};

async function attachAdjustmentDataBestEffort(assetId: string, filepath: string): Promise<void> {
  try {
    const adjustmentPath = findAdjustmentData(filepath);
    if (adjustmentPath) {
      const adjustmentData = new Blob([await readFile(adjustmentPath)]);
      await attachAssetCompanions({ id: assetId, body: { adjustmentData } });
    }
  } catch (error) {
    console.warn(`Could not keep the adjustment data of ${filepath}: ${error}`);
  }
}

export const findSidecar = (filepath: string): string | undefined => {
  const parsed = path.parse(filepath);
  const stemPath = path.join(parsed.dir, parsed.name);

  for (const candidate of [`${filepath}.xmp`, `${stemPath}.xmp`]) {
    try {
      statSync(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return undefined;
};

function collectActiveSidecarsInDir(dir: string, deletingPaths: Set<string>): Set<string> | false {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }

  const referenced = new Set<string>();
  for (const entry of entries) {
    const entryPath = path.join(dir, entry);
    if (deletingPaths.has(entryPath) || path.extname(entry).toLowerCase() === '.xmp') {
      continue;
    }
    referenced.add(path.join(dir, `${path.parse(entry).name}.xmp`).toLowerCase());
    referenced.add(`${entryPath}.xmp`.toLowerCase());
  }
  return referenced;
}

async function confirmDuplicates(filepaths: string[], concurrency: number) {
  const confirmed = new Map<string, Stats>();
  const trashed: string[] = [];
  const unconfirmed: string[] = [];
  const hashed = new Map<string, { stats: Stats; items: AssetBulkUploadCheckItem[] }>();

  for (const batch of chunk(filepaths, concurrency)) {
    await Promise.all(
      batch.map(async (filepath) => {
        try {
          const entryStats = await stat(filepath);
          const digests = await hashFile(filepath);
          hashed.set(filepath, {
            stats: entryStats,
            items: [
              { id: filepath, checksum: digests.sha256 },
              { id: filepath, checksum: digests.sha1 },
            ],
          });
        } catch (error) {
          unconfirmed.push(filepath);
          console.log(`Failed to read ${filepath}: ${error}`);
        }
      }),
    );
  }

  for (const batch of chunk([...hashed], CONFIRM_DUPLICATE_BATCH_LIMIT)) {
    let matches = new Map<string, TrackedAsset>();
    try {
      const { results } = await checkBulkUpload({
        assetBulkUploadCheckDto: { assets: batch.flatMap(([, entry]) => entry.items) },
      });
      matches = resolveDuplicateMatches(results as BulkCheckResults);
    } catch (error) {
      console.log(`Failed to check ${batch.length} duplicate${s(batch.length)}: ${error}`);
    }

    for (const [filepath, { stats: entryStats }] of batch) {
      const match = matches.get(filepath);
      if (!match) {
        unconfirmed.push(filepath);
      } else if (match.isTrashed) {
        trashed.push(filepath);
      } else {
        confirmed.set(filepath, entryStats);
      }
    }
  }

  return { confirmed, trashed, unconfirmed };
}

async function isFileUnchanged(filepath: string, priorStats: Stats): Promise<boolean> {
  try {
    const current = await stat(filepath);
    return current.size === priorStats.size && current.mtimeMs === priorStats.mtimeMs;
  } catch {
    return false;
  }
}

function logKeptFiles(files: string[], reason: string): void {
  if (files.length === 0) {
    return;
  }
  console.log(`Keeping ${files.length} local file${s(files.length)}, because ${reason}:`);
  for (const filepath of files) {
    console.log(`- ${filepath}`);
  }
}

export const deleteFiles = async (
  uploaded: TrackedAsset[],
  duplicates: TrackedAsset[],
  options: UploadOptionsDto,
): Promise<void> => {
  const duplicateCandidates = [
    ...(options.delete ? uploaded.filter(({ duplicate }) => duplicate) : []),
    ...(options.deleteDuplicates ? duplicates : []),
  ];

  const trashedPaths = duplicateCandidates.filter(({ isTrashed }) => isTrashed).map(({ filepath }) => filepath);
  const toVerify = new Set(duplicateCandidates.map(({ filepath }) => filepath)).difference(new Set(trashedPaths));

  const { confirmed, unconfirmed, ...rechecked } = await confirmDuplicates(
    options.dryRun ? [] : [...toVerify],
    options.concurrency,
  );
  trashedPaths.push(...rechecked.trashed);

  logKeptFiles(trashedPaths, 'the copy on the server is in Trash');
  logKeptFiles(unconfirmed, 'the server did not confirm that it has a copy outside Trash');

  const filesToDelete = new Set(
    [...(options.delete ? uploaded : []), ...(options.deleteDuplicates ? duplicates : [])].map(
      ({ filepath }) => filepath,
    ),
  ).difference(new Set([...trashedPaths, ...unconfirmed]));

  if (options.dryRun) {
    console.log(`Would have deleted ${filesToDelete.size} local asset${s(filesToDelete.size)}`);
    return;
  }

  if (filesToDelete.size === 0) {
    return;
  }

  console.log('Deleting assets that have been uploaded...');
  const deletionBar = new SingleBar(
    { format: 'Deleting local assets | {bar} | {percentage}% | ETA: {eta}s | {value}/{total} assets' },
    Presets.shades_classic,
  );
  deletionBar.start(filesToDelete.size, 0);

  const modifiedFiles: string[] = [];
  const keptSidecars = new Set<string>();

  try {
    const sidecarsToDelete = new Set<string>();
    const uploadedWithSidecar = new Set(
      options.delete ? uploaded.filter(({ duplicate }) => !duplicate).map(({ filepath }) => filepath) : [],
    );
    const resolvedTargets = new Set([...filesToDelete].map((filepath) => path.resolve(filepath)));
    const activeByDirectory = new Map<string, Set<string> | false>();

    for (const filepath of filesToDelete) {
      const sidecar = findSidecar(filepath);
      if (!sidecar || filesToDelete.has(sidecar)) {
        continue;
      }
      if (!uploadedWithSidecar.has(filepath)) {
        keptSidecars.add(sidecar);
        continue;
      }

      const resolvedSidecar = path.resolve(sidecar);
      const dir = path.dirname(resolvedSidecar);
      let activeSidecars = activeByDirectory.get(dir);
      if (activeSidecars === undefined) {
        activeSidecars = collectActiveSidecarsInDir(dir, resolvedTargets);
        activeByDirectory.set(dir, activeSidecars);
      }
      if (activeSidecars && !activeSidecars.has(resolvedSidecar.toLowerCase())) {
        sidecarsToDelete.add(sidecar);
      }
    }

    for (const kept of keptSidecars) {
      sidecarsToDelete.delete(kept);
    }

    for (const batch of chunk([...filesToDelete], options.concurrency)) {
      await Promise.all(
        batch.map(async (filepath) => {
          const verifiedStats = confirmed.get(filepath);
          if (verifiedStats && !(await isFileUnchanged(filepath, verifiedStats))) {
            modifiedFiles.push(filepath);
          } else {
            await unlink(filepath);
          }
        }),
      );
      deletionBar.increment(batch.length);
    }

    for (const batch of chunk([...sidecarsToDelete], options.concurrency)) {
      await Promise.all(batch.map((sidecarPath) => unlink(sidecarPath)));
    }
  } finally {
    deletionBar.stop();
  }

  logKeptFiles(modifiedFiles, 'the file changed or is gone since it was checked');
  if (keptSidecars.size > 0) {
    console.log(
      `Kept ${keptSidecars.size} XMP sidecar${s(keptSidecars.size)} of duplicates, which the server doesn't have`,
    );
  }
};

export const updateAlbums = async (assets: TrackedAsset[], options: UploadOptionsDto): Promise<void> => {
  if (!options.album && !options.albumName) {
    return;
  }

  const { dryRun, concurrency } = options;
  const albums = await getAllAlbums({});
  const existingAlbums = new Map(albums.map((album) => [album.albumName, album.id]));
  const assetIdsByAlbumName = new Map<string, string[]>();

  for (const { filepath, id } of assets) {
    const albumName = getAlbumName(filepath, options);
    if (!albumName) {
      continue;
    }
    const bucket = assetIdsByAlbumName.get(albumName);
    if (bucket) {
      bucket.push(id);
    } else {
      assetIdsByAlbumName.set(albumName, [id]);
    }
  }

  const missingAlbumNames = assetIdsByAlbumName
    .keys()
    .filter((name) => !existingAlbums.has(name))
    .toArray();

  if (dryRun) {
    console.log(`Would have created ${missingAlbumNames.length} new album${s(missingAlbumNames.length)}`);
    console.log(`Would have updated albums of ${assets.length} asset${s(assets.length)}`);
    return;
  }

  const creationBar = new SingleBar(
    { format: 'Creating albums | {bar} | {percentage}% | ETA: {eta}s | {value}/{total} albums' },
    Presets.shades_classic,
  );
  creationBar.start(missingAlbumNames.length, 0);

  try {
    for (const nameBatch of chunk(missingAlbumNames, concurrency)) {
      const created = await Promise.all(nameBatch.map((albumName) => createAlbum({ createAlbumDto: { albumName } })));
      for (const { id, albumName } of created) {
        existingAlbums.set(albumName, id);
      }
      creationBar.increment(nameBatch.length);
    }
  } finally {
    creationBar.stop();
  }

  console.log(`Successfully created ${missingAlbumNames.length} new album${s(missingAlbumNames.length)}`);
  console.log(`Successfully updated ${assets.length} asset${s(assets.length)}`);

  const assetIdsByAlbumId = new Map<string, string[]>();
  for (const [albumName, ids] of assetIdsByAlbumName) {
    const albumId = existingAlbums.get(albumName);
    if (!albumId) {
      continue;
    }
    const existing = assetIdsByAlbumId.get(albumId);
    if (existing) {
      existing.push(...ids);
    } else {
      assetIdsByAlbumId.set(albumId, [...ids]);
    }
  }

  const assignBar = new SingleBar(
    { format: 'Adding assets to albums | {bar} | {percentage}% | ETA: {eta}s | {value}/{total} assets' },
    Presets.shades_classic,
  );
  assignBar.start(assets.length, 0);

  const batchLimit = Math.min(1000 * concurrency, MAX_ALBUM_ADD_BATCH);
  try {
    for (const [albumId, ids] of assetIdsByAlbumId) {
      for (const idBatch of chunk(ids, batchLimit)) {
        await addAssetsToAlbum({ id: albumId, bulkIdsDto: { ids: idBatch } });
        assignBar.increment(idBatch.length);
      }
    }
  } finally {
    assignBar.stop();
  }
};

export const getAlbumName = (filepath: string, options: UploadOptionsDto): string =>
  options.albumName ?? path.basename(path.dirname(filepath));
