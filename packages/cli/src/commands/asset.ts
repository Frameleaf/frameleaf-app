import {
  AssetBulkUploadCheckItem,
  AssetBulkUploadCheckResult,
  AssetMediaResponseDto,
  AssetMediaStatus,
  AssetRejectReason,
  AssetUploadAction,
  AssetVisibility,
  Permission,
  ResumableUploadError,
  ResumableUploadInput,
  ResumableUploadLimits,
  addAssetsToAlbum,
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
  resumeResumableUpload,
  startResumableUpload,
} from '@frameleaf/sdk';
import byteSize from 'byte-size';
import { Matcher, watch as watchFs } from 'chokidar';
import { MultiBar, Presets, SingleBar } from 'cli-progress';
import { chunk } from 'lodash-es';
import micromatch from 'micromatch';
import { once } from 'node:events';
import { Stats, createReadStream, readdirSync, statSync } from 'node:fs';
import { open, readFile, stat, unlink } from 'node:fs/promises';
import path, { basename } from 'node:path';
import { Queue } from 'src/queue.js';
import { UploadState, uploadStateKey } from 'src/upload-state.js';
import { BaseOptions, Batcher, authenticate, crawl, hashFile, requirePermissions, s, sha256 } from 'src/utils.js';

const UPLOAD_WATCH_BATCH_SIZE = 100;
const UPLOAD_WATCH_DEBOUNCE_TIME_MS = 10_000;
/** FL-849: a watched file is uploaded once its size has stayed the same this long. */
const UPLOAD_WATCH_STABLE_MS = 5000;

// TODO figure out why `id` is missing
type AssetBulkUploadCheckResults = Array<AssetBulkUploadCheckResult & { id: string }>;
/**
 * `duplicate` marks an upload the server answered as a duplicate: it kept the asset it had, without this file's XMP.
 * `isTrashed` marks a duplicate whose only copy on the server is in Trash.
 */
type Asset = { id: string; filepath: string; duplicate?: true; isTrashed?: true };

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
  /** False (`--no-resume`) starts every file from the beginning instead of continuing a saved upload. */
  resume?: boolean;
}

/** The account deleted this item and asked for it not to be uploaded again: skipped, not failed. */
const DELETED = 'deleted' as const;

class UploadFile extends File {
  constructor(
    private filepath: string,
    private _size: number,
  ) {
    super([], basename(filepath));
  }

  get size() {
    return this._size;
  }

  stream() {
    return createReadStream(this.filepath) as any;
  }
}

const uploadBatch = async (files: string[], options: UploadOptionsDto) => {
  const hashes = new Map<string, string>();
  const { newFiles, duplicates } = await checkForDuplicates(files, options, hashes);
  const newAssets = await uploadFiles(newFiles, options, hashes);
  if (options.jsonOutput) {
    console.log(JSON.stringify({ newFiles, duplicates, newAssets }, undefined, 4));
  }
  await updateAlbums([...newAssets, ...duplicates], options);

  await deleteFiles(newAssets, duplicates, options);
};

export const startWatch = async (
  paths: string[],
  options: UploadOptionsDto,
  {
    batchSize = UPLOAD_WATCH_BATCH_SIZE,
    debounceTimeMs = UPLOAD_WATCH_DEBOUNCE_TIME_MS,
    stableMs = UPLOAD_WATCH_STABLE_MS,
  }: { batchSize?: number; debounceTimeMs?: number; stableMs?: number } = {},
) => {
  const watcherIgnored: Matcher[] = [];
  const { image, video } = await getSupportedMediaTypes();
  const extensions = new Set([...image, ...video]);

  if (options.ignore) {
    watcherIgnored.push((path) => micromatch.contains(path, `**/${options.ignore}`));
  }

  const pathsBatcher = new Batcher<string>({
    batchSize,
    debounceTimeMs,
    onBatch: async (paths: string[]) => {
      const uniquePaths = [...new Set(paths)];
      await uploadBatch(uniquePaths, options);
    },
  });

  const onFile = (path: string, stats?: Stats) => {
    if (stats?.isDirectory()) {
      return;
    }
    const ext = '.' + path.slice(path.lastIndexOf('.') + 1).toLowerCase();
    if (!extensions.has(ext)) {
      return;
    }

    if (!options.progress) {
      // logging when progress is disabled as it can cause issues with the progress bar rendering
      console.log(`Change detected: ${path}`);
    }
    pathsBatcher.add(path);
  };
  const fsWatcher = watchFs(paths, {
    ignoreInitial: true,
    ignored: watcherIgnored,
    alwaysStat: true,
    awaitWriteFinish: { stabilityThreshold: stableMs, pollInterval: Math.min(500, stableMs) },
    depth: options.recursive ? undefined : 0,
    persistent: true,
  })
    .on('add', onFile)
    .on('change', onFile)
    .on('error', (error) => console.error(`Watcher error: ${error}`));

  const stop = async () => {
    process.off('SIGINT', onInterrupt);
    await fsWatcher.close();
  };
  const onInterrupt = async () => {
    console.log('Exiting...');
    await stop();
    process.exit();
  };
  process.on('SIGINT', onInterrupt);
  try {
    await once(fsWatcher, 'ready');
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
};

export const upload = async (paths: string[], baseOptions: BaseOptions, options: UploadOptionsDto) => {
  await authenticate(baseOptions);
  await requirePermissions([Permission.AssetUpload]);

  const scanFiles = await scan(paths, options);

  if (scanFiles.length === 0) {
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
    // watcher does not handle the initial scan
    // as the scan() is a more efficient quick start with batched results
  }

  await uploadBatch(scanFiles, options);
};

const scan = async (pathsToCrawl: string[], options: UploadOptionsDto) => {
  const { image, video } = await getSupportedMediaTypes();

  console.log('Crawling for assets...');
  const files = await crawl({
    pathsToCrawl,
    recursive: options.recursive,
    exclusionPattern: options.ignore,
    includeHidden: options.includeHidden,
    extensions: [...image, ...video],
  });

  return files;
};

/**
 * The item the server already has for each file, by the file's path. Every file is submitted once per digest, so a
 * match on either digest counts, and one outside Trash comes before one in it.
 */
const findMatches = (results: AssetBulkUploadCheckResults) => {
  const matches = new Map<string, Asset>();
  for (const { id: filepath, assetId, action, reason, isTrashed } of results) {
    if (action === AssetUploadAction.Accept || reason !== AssetRejectReason.Duplicate || !assetId) {
      continue;
    }
    const known = matches.get(filepath);
    if (!known || (known.isTrashed && !isTrashed)) {
      matches.set(filepath, { id: assetId, filepath, ...(isTrashed && { isTrashed }) });
    }
  }
  return matches;
};

const LOCK_BATCH_SIZE = 100;

/**
 * Locks every copy outside Trash the server named, in small groups; a group the server refuses is locked one item at a
 * time, so one refusal never fails the others. Returns the files with a copy that could not be locked, with the reason.
 */
const lockMatches = async (results: AssetBulkUploadCheckResults) => {
  const files = new Map<string, Set<string>>();
  for (const { id: filepath, assetId, action, reason, isTrashed } of results) {
    if (action === AssetUploadAction.Accept || reason !== AssetRejectReason.Duplicate || !assetId || isTrashed) {
      continue;
    }
    files.set(assetId, (files.get(assetId) ?? new Set()).add(filepath));
  }
  const failed = new Map<string, unknown>();
  for (const ids of chunk(files.keys().toArray(), LOCK_BATCH_SIZE)) {
    try {
      await lockAssets({ bulkIdsDto: { ids } });
    } catch {
      for (const id of ids) {
        try {
          await lockAssets({ bulkIdsDto: { ids: [id] } });
        } catch (error) {
          for (const filepath of files.get(id)!) {
            failed.set(filepath, error);
          }
        }
      }
    }
  }
  return failed;
};

/** `hashes` receives each hashed file's SHA-256, so a resumable upload doesn't read the file twice. */
export const checkForDuplicates = async (
  files: string[],
  { concurrency, dryRun, skipHash, progress, visibility, watch }: UploadOptionsDto,
  hashes = new Map<string, string>(),
) => {
  if (skipHash) {
    console.log('Skipping hash check, assuming all files are new');
    return { newFiles: files, duplicates: [] };
  }

  let multiBar: MultiBar | undefined;
  const onInterrupt = () => {
    multiBar?.stop();
    process.exit(0);
  };
  let totalSize = 0;
  const statsMap = new Map<string, Stats>();

  // Calculate total size first
  for (const batch of chunk(files, concurrency)) {
    const stats = await Promise.all(batch.map((filepath) => stat(filepath)));
    for (const [index, filepath] of batch.entries()) {
      statsMap.set(filepath, stats[index]);
      totalSize += stats[index].size;
    }
  }

  try {
    if (progress) {
      multiBar = new MultiBar(
        {
          format: '{message} | {bar} | {percentage}% | ETA: {eta_formatted} | {value}/{total}',
          formatValue: (v: number, options, type) => {
            // Don't format percentage
            if (type === 'percentage') {
              return v.toString();
            }
            return byteSize(v).toString();
          },
          etaBuffer: 100, // Increase samples for ETA calculation
        },
        Presets.shades_classic,
      );

      // Ensure we restore cursor on interrupt
      process.once('SIGINT', onInterrupt);
    } else {
      console.log(`Received ${files.length} files (${byteSize(totalSize)}), hashing...`);
    }

    const hashProgressBar = multiBar?.create(totalSize, 0, {
      message: 'Hashing files          ',
    });
    const checkProgressBar = multiBar?.create(totalSize, 0, {
      message: 'Checking for duplicates',
    });

    const newFiles: string[] = [];
    const duplicates: Asset[] = [];
    let deletedCount = 0;
    let unnamedCount = 0;
    const lockFailures = new Map<string, unknown>();

    const checkBulkUploadQueue = new Queue<AssetBulkUploadCheckItem[], void>(
      async (assets: AssetBulkUploadCheckItem[]) => {
        const response = await checkBulkUpload({ assetBulkUploadCheckDto: { assets } });

        const results = response.results as AssetBulkUploadCheckResults;

        const checkedFiles = new Set(results.map(({ id }) => id));
        const matches = findMatches(results);
        // refused without a copy to name: deleted by the account, or an item this session does not see
        const refused = new Map(
          results
            .filter(
              ({ action, reason }) =>
                action !== AssetUploadAction.Accept && reason !== AssetRejectReason.UnsupportedFormat,
            )
            .map(({ id, deletedByOwner }) => [id, deletedByOwner]),
        );

        // Into Locked, a file the library already has is not sent, so its copies are locked here. One the server does
        // not name is sent: the server locks it.
        const isLockedUpload = visibility === AssetVisibility.Locked;
        const unlocked = isLockedUpload && !dryRun ? await lockMatches(results) : new Map<string, unknown>();

        // Update progress based on total size of processed files
        let processedSize = 0;
        for (const filepath of checkedFiles) {
          const duplicate = matches.get(filepath);
          if (unlocked.has(filepath)) {
            lockFailures.set(filepath, unlocked.get(filepath));
          } else if (duplicate) {
            duplicates.push(duplicate);
          } else if (!refused.has(filepath) || (isLockedUpload && !refused.get(filepath))) {
            newFiles.push(filepath);
          } else if (refused.get(filepath)) {
            deletedCount++;
          } else {
            unnamedCount++;
          }

          const stats = statsMap.get(filepath);
          processedSize += stats?.size || 0;
        }
        checkProgressBar?.increment(processedSize);
      },
      { concurrency, retry: 3 },
    );

    let checkBulkUploadRequests: AssetBulkUploadCheckItem[] = [];

    const queue = new Queue<string, void>(
      async (filepath: string) => {
        const stats = statsMap.get(filepath);
        if (!stats) {
          throw new Error(`Stats not found for ${filepath}`);
        }
        // The server persists SHA-256 for assets uploaded after the SHA-256
        // transition and SHA-1 for legacy rows, and matches the supplied digest
        // byte-for-byte. Submit both digests for each file so duplicates are found
        // against either kind of row; the two items share the same `id` and are
        // always sent in the same batch, so the check queue can aggregate them.
        const { sha1, sha256 } = await hashFile(filepath);
        hashes.set(filepath, sha256);
        const dtos = [
          { id: filepath, checksum: sha256 },
          { id: filepath, checksum: sha1 },
        ];

        checkBulkUploadRequests.push(...dtos);
        if (checkBulkUploadRequests.length >= 5000) {
          const batch = checkBulkUploadRequests;
          checkBulkUploadRequests = [];
          void checkBulkUploadQueue.push(batch);
        }

        hashProgressBar?.increment(stats.size);
      },
      { concurrency, retry: 3 },
    );

    for (const item of files) {
      void queue.push(item);
    }

    await queue.drained();

    if (checkBulkUploadRequests.length > 0) {
      void checkBulkUploadQueue.push(checkBulkUploadRequests);
    }

    await checkBulkUploadQueue.drained();

    multiBar?.stop();
    multiBar = undefined;

    console.log(`Found ${newFiles.length} new files and ${duplicates.length} duplicate${s(duplicates.length)}`);
    if (deletedCount > 0) {
      console.log(`Skipped ${deletedCount} file${s(deletedCount)} deleted in Frameleaf`);
    }
    if (unnamedCount > 0) {
      console.log(`Skipped ${unnamedCount} file${s(unnamedCount)} the server has but does not show here`);
    }

    // Report failures
    const failedTasks = queue.tasks.filter((task) => task.status === 'failed');
    if (failedTasks.length > 0) {
      console.log(`Failed to verify ${failedTasks.length} file${s(failedTasks.length)}:`);
      for (const task of failedTasks) {
        console.log(`- ${task.data} - ${task.error}`);
      }
    }
    // A failed duplicate-check batch leaves its files neither new nor duplicate, so they are skipped.
    const failedChecks = checkBulkUploadQueue.tasks.filter((task) => task.status === 'failed');
    if (failedChecks.length > 0) {
      const failedFiles = new Set(failedChecks.flatMap((task) => task.data.map(({ id }) => id)));
      console.log(`Failed to check ${failedFiles.size} file${s(failedFiles.size)} for duplicates:`);
      for (const task of failedChecks) {
        for (const filepath of new Set(task.data.map(({ id }) => id))) {
          console.log(`- ${filepath} - ${task.error}`);
        }
      }
    }
    // A copy that could not be locked is no confirmed duplicate: the file is neither sent nor deleted.
    if (lockFailures.size > 0) {
      console.log(`Failed to move ${lockFailures.size} existing item${s(lockFailures.size)} to Locked:`);
      for (const [filepath, error] of lockFailures) {
        console.log(`- ${filepath} - ${error}`);
      }
    }
    // a watch goes on to later files, so one failure is not how the whole run went
    if (!watch && (failedTasks.length > 0 || failedChecks.length > 0 || lockFailures.size > 0)) {
      process.exitCode = 1;
    }

    return { newFiles, duplicates };
  } finally {
    process.off('SIGINT', onInterrupt);
    multiBar?.stop();
  }
};

export const uploadFiles = async (
  files: string[],
  options: UploadOptionsDto,
  hashes = new Map<string, string>(),
): Promise<Asset[]> => {
  const { dryRun, concurrency, progress } = options;
  if (files.length === 0) {
    console.log('All assets were already uploaded, nothing to do.');
    return [];
  }

  // Compute total size first
  let totalSize = 0;
  const statsMap = new Map<string, Stats>();
  for (const batch of chunk(files, concurrency)) {
    const stats = await Promise.all(batch.map((filepath) => stat(filepath)));
    for (const [index, filepath] of batch.entries()) {
      statsMap.set(filepath, stats[index]);
      totalSize += stats[index].size;
    }
  }

  if (dryRun) {
    console.log(`Would have uploaded ${files.length} asset${s(files.length)} (${byteSize(totalSize)})`);
    return files.map((filepath) => ({ id: '', filepath }));
  }

  let uploadProgress: SingleBar | undefined;

  if (progress) {
    uploadProgress = new SingleBar(
      {
        format: 'Uploading assets | {bar} | {percentage}% | ETA: {eta_formatted} | {value_formatted}/{total_formatted}',
      },
      Presets.shades_classic,
    );
  } else {
    console.log(`Uploading ${files.length} asset${s(files.length)} (${byteSize(totalSize)})`);
  }
  uploadProgress?.start(totalSize, 0);
  uploadProgress?.update({ value_formatted: 0, total_formatted: byteSize(totalSize) });

  let duplicateCount = 0;
  let duplicateSize = 0;
  let successCount = 0;
  let successSize = 0;
  let deletedCount = 0;
  // Bytes the server has confirmed of files still uploading, so the bar moves during a big file.
  const committed = new Map<string, number>();
  const showProgress = () => {
    const value = successSize + duplicateSize + committed.values().reduce((sum, bytes) => sum + bytes, 0);
    uploadProgress?.update(value, { value_formatted: byteSize(value) });
  };
  const transfer = await uploadTransfer(options);

  const newAssets: Asset[] = [];

  const queue = new Queue<string, AssetMediaResponseDto | typeof DELETED>(
    async (filepath: string) => {
      const stats = statsMap.get(filepath);
      if (!stats) {
        throw new Error(`Stats not found for ${filepath}`);
      }

      let response;
      try {
        response = await uploadFile(filepath, stats, options, transfer, hashes.get(filepath), (bytes) => {
          committed.set(filepath, bytes);
          showProgress();
        });
      } finally {
        committed.delete(filepath);
      }
      if (response === DELETED) {
        deletedCount++;
        showProgress();
        return response;
      }
      if (options.visibility !== AssetVisibility.Locked) {
        await keepAdjustmentData(response.id, filepath);
      }
      const isDuplicate = response.status === AssetMediaStatus.Duplicate;
      newAssets.push({ id: response.id, filepath, ...(isDuplicate && { duplicate: isDuplicate }) });
      if (isDuplicate) {
        duplicateCount++;
        duplicateSize += stats.size ?? 0;
      } else {
        successCount++;
        successSize += stats.size ?? 0;
      }

      showProgress();

      return response;
    },
    { concurrency, retry: 3 },
  );

  for (const item of files) {
    void queue.push(item);
  }

  await queue.drained();

  uploadProgress?.stop();

  console.log(`Successfully uploaded ${successCount} new asset${s(successCount)} (${byteSize(successSize)})`);
  if (duplicateCount > 0) {
    console.log(`Skipped ${duplicateCount} duplicate asset${s(duplicateCount)} (${byteSize(duplicateSize)})`);
  }
  if (deletedCount > 0) {
    console.log(`Skipped ${deletedCount} file${s(deletedCount)} deleted in Frameleaf`);
  }

  // Report failures
  const failedTasks = queue.tasks.filter((task) => task.status === 'failed');
  if (failedTasks.length > 0) {
    console.log(`Failed to upload ${failedTasks.length} asset${s(failedTasks.length)}:`);
    for (const task of failedTasks) {
      console.log(`- ${task.data} - ${task.error}`);
    }
    if (!options.watch) {
      process.exitCode = 1;
    }
  }

  return newAssets;
};

type Transfer = { limits?: ResumableUploadLimits; state?: UploadState; imageExtensions?: Set<string> };
const notices = { oneShot: false };

/** FL-849: whether this server takes resumable uploads; asked once per run. An older server gets multipart. */
const uploadTransfer = async (options: UploadOptionsDto): Promise<Transfer> => {
  if (options.dryRun) {
    return {};
  }
  const { baseUrl, headers } = defaults;
  let limits: ResumableUploadLimits | undefined;
  try {
    limits = (await getUploadLimits({ baseUrl, headers: headers as Record<string, string> })) ?? undefined;
  } catch {
    // Unreachable or refused here: the one-piece upload reports the real error.
  }
  if (!limits) {
    if (!notices.oneShot) {
      notices.oneShot = true;
      console.log('This server takes each file in one piece, so an interrupted file starts again from the beginning.');
    }
    return {};
  }
  const { image } = await getSupportedMediaTypes();
  return { limits, state: new UploadState(), imageExtensions: new Set(image) };
};

const isDeletedByOwner = (error: unknown) =>
  error instanceof ResumableUploadError && error.reason === 'deleted_by_owner';

/** The server refused to open another resumable upload because the account already has its limit in progress. */
const isTooManyIncomplete = (error: unknown) =>
  error instanceof ResumableUploadError && error.status === 429 && error.message.startsWith('create:');

/** A media type the server accepts on create; the asset's own type still comes from its file name. */
const mediaType = (filepath: string, isImage: boolean) =>
  `${isImage ? 'image' : 'video'}/${
    path
      .extname(filepath)
      .slice(1)
      .toLowerCase()
      .replaceAll(/[^\da-z.+-]/g, '') || 'octet-stream'
  }`;

const uploadFile = async (
  input: string,
  stats: Stats,
  options: UploadOptionsDto,
  transfer?: Transfer,
  knownSha256?: string,
  onCommitted?: (bytes: number) => void,
): Promise<AssetMediaResponseDto | typeof DELETED> => {
  if (!transfer?.limits || !transfer.state) {
    return uploadMultipart(input, stats, options);
  }
  const { baseUrl, headers } = defaults;
  const state = transfer.state;
  const digest = knownSha256 ?? (await sha256(input, 'hex'));
  const key = uploadStateKey(baseUrl, input, stats.size, stats.mtimeMs, digest);
  const modifiedAt = stats.mtime.toISOString();
  const sidecarPath = findSidecar(input);
  const handle = await open(input, 'r');
  const request: ResumableUploadInput = {
    baseUrl,
    headers: headers as Record<string, string>,
    size: stats.size,
    sha256: digest,
    contentType: mediaType(input, !!transfer.imageExtensions?.has(path.extname(input).toLowerCase())),
    metadata: {
      filename: basename(input),
      fileCreatedAt: modifiedAt,
      fileModifiedAt: modifiedAt,
      isFavorite: false,
      ...(options.visibility && { visibility: options.visibility }),
    },
    readChunk: async (offset, length) => {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    },
    onResource: async (url) => {
      // The XMP goes with the photo, before any of its bytes. The upload is remembered only once it
      // has it: resuming one without would publish the photo alone, and --delete would then remove
      // the only copy of the XMP.
      if (sidecarPath) {
        try {
          const sidecarData = new Blob([await readFile(sidecarPath)]);
          await attachAssetUploadSidecar({ id: url.slice(url.lastIndexOf('/') + 1), body: { sidecarData } });
        } catch (error) {
          try {
            await cancelResumableUpload(url, { baseUrl, headers: headers as Record<string, string> });
          } catch {
            // the server lets an abandoned upload expire
          }
          throw error;
        }
      }
      state.set(key, url);
    },
    onProgress: (bytes) => {
      state.touch(key);
      onCommitted?.(bytes);
    },
  };
  try {
    const saved = options.resume === false ? undefined : state.get(key);
    let result;
    if (saved) {
      try {
        result = await resumeResumableUpload(saved, request);
      } catch (error) {
        // Gone or expired on the server: start again.
        if (!(error instanceof ResumableUploadError) || error.reason !== 'unavailable') {
          throw error;
        }
        state.delete(key);
        result = await startResumableUpload(request);
      }
    } else {
      result = await startResumableUpload(request);
    }
    state.delete(key);
    return { id: result.id, status: result.status as AssetMediaStatus };
  } catch (error) {
    if (isDeletedByOwner(error)) {
      state.delete(key);
      return DELETED;
    }
    if (isTooManyIncomplete(error)) {
      // The server holds a few incomplete uploads per account; with more files in flight this one goes in one piece.
      state.delete(key);
      return uploadMultipart(input, stats, options);
    }
    // Kept in the state file: the next run (or the queue's retry) continues from the server's offset.
    throw error;
  } finally {
    await handle.close();
  }
};

const uploadMultipart = async (
  input: string,
  stats: Stats,
  { visibility }: UploadOptionsDto,
): Promise<AssetMediaResponseDto | typeof DELETED> => {
  const { baseUrl, headers } = defaults;

  const formData = new FormData();
  const modifiedAt = stats.mtime.toISOString();
  formData.append('fileCreatedAt', modifiedAt);
  formData.append('fileModifiedAt', modifiedAt);
  formData.append('fileSize', String(stats.size));
  formData.append('isFavorite', 'false');
  formData.append('assetData', new UploadFile(input, stats.size));
  if (visibility) {
    formData.append('visibility', visibility);
  }

  const sidecarPath = findSidecar(input);
  if (sidecarPath) {
    try {
      const stats = await stat(sidecarPath);
      const sidecarData = new UploadFile(sidecarPath, stats.size);
      formData.append('sidecarData', sidecarData);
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
    const text = await response.text();
    if (response.status === 409 && text.includes('deleted_by_owner')) {
      return DELETED;
    }
    throw new Error(text);
  }

  return response.json() as Promise<AssetMediaResponseDto>;
};

const isVideoName = (name: string) => /\.(mov|mp4|m4v)$/i.test(name);

/**
 * FL-2188: the Photos adjustment data (`IMG_1234.AAE`) copied off an iPhone or a Mac beside this file, when it is
 * the file the AAE goes with: Apple's edit (`IMG_E1234.*`) when the folder has one, else `IMG_1234` itself, and a
 * Live Photo's still rather than its video.
 */
export const findAdjustmentData = (filepath: string): string | undefined => {
  const { dir, name } = path.parse(filepath);
  const edit = /^(img)_e(\d+)$/i.exec(name);
  const stem = edit ? `${edit[1]}_${edit[2]}` : name;
  const found = [`${stem}.AAE`, `${stem}.aae`]
    .map((file) => path.join(dir, file))
    .find((file) => {
      try {
        return statSync(file).isFile();
      } catch {
        return false;
      }
    });
  if (!found || edit) {
    return found;
  }
  // ponytail: one directory listing per file that has an AAE of its own name
  const siblings = readdirSync(dir).filter((entry) => entry !== basename(filepath));
  const original = /^(img)_(\d+)$/i.exec(name);
  const editSibling = original && new RegExp(String.raw`^${original[1]}_e${original[2]}\.`, 'i');
  if (editSibling && siblings.some((entry) => editSibling.test(entry))) {
    return;
  }
  const hasStillSibling = siblings.some(
    (entry) =>
      path.parse(entry).name.toLowerCase() === name.toLowerCase() &&
      !/\.(aae|xmp)$/i.test(entry) &&
      !isVideoName(entry),
  );
  return isVideoName(filepath) && hasStillSibling ? undefined : found;
};

/** FL-2188: keeps the AAE with the photo just uploaded, best effort: a photo is never failed for its AAE. */
const keepAdjustmentData = async (id: string, filepath: string) => {
  try {
    const found = findAdjustmentData(filepath);
    if (found) {
      await attachAssetCompanions({ id, body: { adjustmentData: new Blob([await readFile(found)]) } });
    }
  } catch (error) {
    console.warn(`Could not keep the adjustment data of ${filepath}: ${error}`);
  }
};

export const findSidecar = (filepath: string): string | undefined => {
  const assetPath = path.parse(filepath);
  const noExtension = path.join(assetPath.dir, assetPath.name);

  // XMP sidecars can come in two filename formats. For a photo named photo.ext, the filenames are photo.ext.xmp and photo.xmp
  for (const sidecarPath of [`${filepath}.xmp`, `${noExtension}.xmp`]) {
    try {
      statSync(sidecarPath);
      return sidecarPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  }
};

// A sidecar named photo.xmp is shared by every original with the stem `photo`; keep it while one stays on disk.
// Paths are lower-cased so a case-only difference counts as "in use": on a case-insensitive filesystem it is the
// same file, and on a case-sensitive one the worst case is keeping a sidecar that could have been removed.
// Returns false when the directory cannot be listed: its references are unknown, so its sidecars are kept.
const sidecarsInUse = (dir: string, selected: Set<string>): Set<string> | false => {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  const inUse = new Set<string>();
  for (const entry of entries) {
    const filepath = path.join(dir, entry);
    if (selected.has(filepath) || path.extname(entry).toLowerCase() === '.xmp') {
      continue;
    }
    inUse.add(path.join(dir, `${path.parse(entry).name}.xmp`).toLowerCase());
    inUse.add(`${filepath}.xmp`.toLowerCase());
  }
  return inUse;
};

/**
 * Asks the server again about files that are duplicates, hashed as they are now: the copy may since have gone to Trash
 * or been removed, and an upload's answer names neither Trash nor, for an item this session may not see, the copy.
 * `confirmed` holds each file that may be deleted, as it was when hashed.
 */
const confirmDuplicates = async (filepaths: string[], concurrency: number) => {
  const confirmed = new Map<string, Stats>();
  const trashed: string[] = [];
  const unconfirmed: string[] = [];
  const hashed = new Map<string, { stats: Stats; items: AssetBulkUploadCheckItem[] }>();
  for (const batch of chunk(filepaths, concurrency)) {
    await Promise.all(
      batch.map(async (filepath) => {
        try {
          const stats = await stat(filepath);
          const { sha1, sha256 } = await hashFile(filepath);
          hashed.set(filepath, {
            stats,
            items: [
              { id: filepath, checksum: sha256 },
              { id: filepath, checksum: sha1 },
            ],
          });
        } catch (error) {
          unconfirmed.push(filepath);
          console.log(`Failed to read ${filepath}: ${error}`);
        }
      }),
    );
  }
  // every file is hashed before the first question, so the answers are fresh when files are deleted
  for (const batch of chunk([...hashed], 2500)) {
    let matches = new Map<string, Asset>();
    try {
      const { results } = await checkBulkUpload({
        assetBulkUploadCheckDto: { assets: batch.flatMap(([, { items }]) => items) },
      });
      matches = findMatches(results as AssetBulkUploadCheckResults);
    } catch (error) {
      console.log(`Failed to check ${batch.length} duplicate${s(batch.length)}: ${error}`);
    }
    for (const [filepath, { stats }] of batch) {
      const match = matches.get(filepath);
      if (!match) {
        unconfirmed.push(filepath);
      } else if (match.isTrashed) {
        trashed.push(filepath);
      } else {
        confirmed.set(filepath, stats);
      }
    }
  }
  return { confirmed, trashed, unconfirmed };
};

const isUnchanged = async (filepath: string, known: Stats) => {
  try {
    const { size, mtimeMs } = await stat(filepath);
    return size === known.size && mtimeMs === known.mtimeMs;
  } catch {
    return false;
  }
};

const reportKept = (files: string[], reason: string) => {
  if (files.length > 0) {
    console.log(`Keeping ${files.length} local file${s(files.length)}, because ${reason}:`);
    for (const filepath of files) {
      console.log(`- ${filepath}`);
    }
  }
};

export const deleteFiles = async (uploaded: Asset[], duplicates: Asset[], options: UploadOptionsDto): Promise<void> => {
  const candidates = [
    ...(options.delete ? uploaded.filter(({ duplicate }) => duplicate) : []),
    ...(options.deleteDuplicates ? duplicates : []),
  ];
  const trashed = candidates.filter(({ isTrashed }) => isTrashed).map(({ filepath }) => filepath);
  const others = new Set(candidates.map(({ filepath }) => filepath)).difference(new Set(trashed));
  // a dry run deletes nothing, so it goes by the first check
  const { confirmed, unconfirmed, ...checked } = await confirmDuplicates(
    options.dryRun ? [] : [...others],
    options.concurrency,
  );
  trashed.push(...checked.trashed);
  reportKept(trashed, 'the copy on the server is in Trash');
  reportKept(unconfirmed, 'the server did not confirm that it has a copy outside Trash');
  const files = new Set(
    [...(options.delete ? uploaded : []), ...(options.deleteDuplicates ? duplicates : [])].map(
      ({ filepath }) => filepath,
    ),
  ).difference(new Set([...trashed, ...unconfirmed]));
  const fileCount = files.size;

  if (options.dryRun) {
    console.log(`Would have deleted ${fileCount} local asset${s(fileCount)}`);
    return;
  }

  if (fileCount === 0) {
    return;
  }

  console.log('Deleting assets that have been uploaded...');
  const deletionProgress = new SingleBar(
    { format: 'Deleting local assets | {bar} | {percentage}% | ETA: {eta}s | {value}/{total} assets' },
    Presets.shades_classic,
  );
  deletionProgress.start(fileCount, 0);

  const changed: string[] = [];
  const keptSidecars = new Set<string>();
  try {
    const sidecars = new Set<string>();
    // Only a new upload took its XMP to the server. A duplicate's XMP was never sent, so it may hold
    // edits the server doesn't have, and stays on disk even when its original is deleted.
    const sentSidecar = new Set(
      options.delete ? uploaded.filter(({ duplicate }) => !duplicate).map(({ filepath }) => filepath) : [],
    );
    const selected = new Set(files.values().map((filepath) => path.resolve(filepath)));
    // Each directory is listed once, however many selected files it holds.
    const inUseByDir = new Map<string, Set<string> | false>();
    for (const filepath of files) {
      const sidecar = findSidecar(filepath);
      if (!sidecar || files.has(sidecar)) {
        continue;
      }
      if (!sentSidecar.has(filepath)) {
        keptSidecars.add(sidecar);
        continue;
      }
      const sidecarPath = path.resolve(sidecar);
      const dir = path.dirname(sidecarPath);
      let inUse = inUseByDir.get(dir);
      if (inUse === undefined) {
        inUse = sidecarsInUse(dir, selected);
        inUseByDir.set(dir, inUse);
      }
      if (inUse && !inUse.has(sidecarPath.toLowerCase())) {
        sidecars.add(sidecar);
      }
    }
    for (const sidecar of keptSidecars) {
      sidecars.delete(sidecar);
    }
    for (const batch of chunk(files.values().toArray(), options.concurrency)) {
      await Promise.all(
        batch.map(async (filepath) => {
          const checked = confirmed.get(filepath);
          if (checked && !(await isUnchanged(filepath, checked))) {
            changed.push(filepath);
          } else {
            await unlink(filepath);
          }
        }),
      );
      deletionProgress.increment(batch.length);
    }
    // Shared sidecars are removed once, after all selected originals were removed.
    for (const batch of chunk(sidecars.values().toArray(), options.concurrency)) {
      await Promise.all(batch.map((filepath) => unlink(filepath)));
    }
  } finally {
    deletionProgress.stop();
  }
  reportKept(changed, 'the file changed or is gone since it was checked');
  if (keptSidecars.size > 0) {
    console.log(
      `Kept ${keptSidecars.size} XMP sidecar${s(keptSidecars.size)} of duplicates, which the server doesn't have`,
    );
  }
};

export const updateAlbums = async (assets: Asset[], options: UploadOptionsDto) => {
  if (!options.album && !options.albumName) {
    return;
  }
  const { dryRun, concurrency } = options;

  const albums = await getAllAlbums({});
  const existingAlbums = new Map(albums.map((album) => [album.albumName, album.id]));
  const assetsByName = new Map<string, string[]>();
  for (const { filepath, id } of assets) {
    const name = getAlbumName(filepath, options);
    if (name) {
      const ids = assetsByName.get(name);
      if (ids) {
        ids.push(id);
      } else {
        assetsByName.set(name, [id]);
      }
    }
  }
  const newAlbums = assetsByName
    .keys()
    .filter((name) => !existingAlbums.has(name))
    .toArray();

  if (dryRun) {
    // TODO print asset counts for new albums
    console.log(`Would have created ${newAlbums.length} new album${s(newAlbums.length)}`);
    console.log(`Would have updated albums of ${assets.length} asset${s(assets.length)}`);
    return;
  }

  const progressBar = new SingleBar(
    { format: 'Creating albums | {bar} | {percentage}% | ETA: {eta}s | {value}/{total} albums' },
    Presets.shades_classic,
  );
  progressBar.start(newAlbums.length, 0);

  try {
    for (const albumNames of chunk(newAlbums, concurrency)) {
      const items = await Promise.all(
        albumNames.map((albumName: string) => createAlbum({ createAlbumDto: { albumName } })),
      );
      for (const { id, albumName } of items) {
        existingAlbums.set(albumName, id);
      }
      progressBar.increment(albumNames.length);
    }
  } finally {
    progressBar.stop();
  }

  console.log(`Successfully created ${newAlbums.length} new album${s(newAlbums.length)}`);
  console.log(`Successfully updated ${assets.length} asset${s(assets.length)}`);

  const albumToAssets = new Map<string, string[]>();
  for (const [name, ids] of assetsByName) {
    const albumId = existingAlbums.get(name);
    if (albumId) {
      const existing = albumToAssets.get(albumId);
      if (existing) {
        for (const id of ids) {
          existing.push(id);
        }
      } else {
        albumToAssets.set(albumId, ids);
      }
    }
  }

  const albumUpdateProgress = new SingleBar(
    { format: 'Adding assets to albums | {bar} | {percentage}% | ETA: {eta}s | {value}/{total} assets' },
    Presets.shades_classic,
  );
  albumUpdateProgress.start(assets.length, 0);

  try {
    for (const [albumId, assets] of albumToAssets) {
      for (const assetBatch of chunk(assets, Math.min(1000 * concurrency, 65_000))) {
        await addAssetsToAlbum({ id: albumId, bulkIdsDto: { ids: assetBatch } });
        albumUpdateProgress.increment(assetBatch.length);
      }
    }
  } finally {
    albumUpdateProgress.stop();
  }
};

// `filepath` valid format:
// - Windows: `D:\\test\\Filename.txt` or `D:/test/Filename.txt`
// - Unix: `/test/Filename.txt`
export const getAlbumName = (filepath: string, options: UploadOptionsDto) => {
  return options.albumName ?? path.basename(path.dirname(filepath));
};
