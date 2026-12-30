import { Injectable } from '@nestjs/common';
import { ZipArchive } from 'archiver';
import { ChokidarOptions, watch as chokidarWatch } from 'chokidar';
import fastGlob from 'fast-glob';
import {
  Dirent,
  ReadOptionsWithBuffer,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  watch,
} from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import { CrawlOptionsDto, WalkOptionsDto } from 'src/dtos/library.dto.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { getDiskUsage } from 'src/utils/disk-usage.js';
import { isOtherLinkOf } from 'src/utils/file-identity.js';
import { LibraryWalkOptions, walkLibraryPaths } from 'src/utils/library-walk.js';
import { mimeTypes } from 'src/utils/mime-types.js';

export interface WatchEvents {
  onReady(): void;
  onAdd(path: string): void;
  onChange(path: string): void;
  onUnlink(path: string): void;
  onError(error: Error): void;
}

export interface ReadStreamResponse {
  stream: Readable;
  type?: string;
  disposition?: string | string[];
  length?: number;
}

export interface ZipDownloadStream extends ReadStreamResponse {
  /** Adds either a filesystem path, an in-memory buffer, or a readable stream to the archive. */
  addFile: (input: string | Buffer | Readable, filename: string) => void;
  finalize: () => Promise<void>;
}

export interface DiskUsage {
  available: number;
  free: number;
  total: number;
}

export type StorageWalkCursor = Array<{ path: string; after?: string }>;

const UNSUPPORTED_FILE_SYNC_CODES = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);
const UNSUPPORTED_DIR_SYNC_CODES = new Set([...UNSUPPORTED_FILE_SYNC_CODES, 'EISDIR', 'EPERM', 'EACCES', 'EBADF']);
const IGNORABLE_RMDIR_CODES = new Set(['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR']);

const errorCodeOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? '';

const compareUtf8Bytes = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

const normalizeWalkRoot = (root: string): string => {
  const trimmed = path.normalize(root).replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
};

const deduplicateTopRoots = (roots: string[]): string[] => {
  const ordered = [...new Set(roots.filter(Boolean).map((root) => normalizeWalkRoot(root)))].sort((left, right) =>
    compareUtf8Bytes(`${left}/`, `${right}/`),
  );

  const uniqueTopRoots: string[] = [];
  for (const candidate of ordered) {
    const isNested = uniqueTopRoots.some((parent) => candidate === parent || candidate.startsWith(`${parent}/`));
    if (!isNested) {
      uniqueTopRoots.push(candidate);
    }
  }
  return uniqueTopRoots;
};

const waitForSourceOrArchiveClose = (source: Readable, archive: ZipArchive): Promise<void> =>
  new Promise((resolve) => {
    const settle = () => {
      source.off('close', settle);
      archive.off('close', settle);
      archive.off('error', settle);
      resolve();
    };
    source.once('close', settle);
    archive.once('close', settle);
    archive.once('error', settle);
  });

@Injectable()
export class StorageRepository {
  watchDir = watch;

  constructor(private logger: LoggingRepository) {
    this.logger.setContext(StorageRepository.name);
  }

  realpath(filepath: string) {
    return fs.realpath(filepath);
  }

  readdir(folder: string): Promise<string[]> {
    return fs.readdir(folder);
  }

  readdirWithTypes(folder: string): Promise<Dirent[]> {
    return fs.readdir(folder, { withFileTypes: true });
  }

  copyFile(source: string, target: string, mode?: number) {
    return fs.copyFile(source, target, mode);
  }

  /** Flushes a file's contents to disk, ignoring mount-level unsupported sync errors while rethrowing I/O failures. */
  async syncFile(filepath: string): Promise<void> {
    const handle = await fs.open(filepath, 'r+').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') {
        throw error;
      }
      return fs.open(filepath, 'r');
    });

    try {
      await handle.sync();
    } catch (error) {
      if (!UNSUPPORTED_FILE_SYNC_CODES.has(errorCodeOf(error))) {
        throw error;
      }
    } finally {
      await handle.close();
    }
  }

  /** Flushes directory metadata to disk, ignoring unsupported directory sync error codes. */
  async syncDirectory(directory: string): Promise<void> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(directory, constants.O_RDONLY);
      await handle.sync();
    } catch (error) {
      if (!UNSUPPORTED_DIR_SYNC_CODES.has(errorCodeOf(error))) {
        throw error;
      }
    } finally {
      await handle?.close();
    }
  }

  /** Creates a hard link, failing with EEXIST if `target` already exists. */
  link(source: string, target: string) {
    return fs.link(source, target);
  }

  /** Reports whether two paths refer to the same underlying file via hard link. */
  isOtherLinkOf(first: string, second: string): Promise<boolean> {
    return isOtherLinkOf(first, second);
  }

  stat(filepath: string) {
    return fs.stat(filepath);
  }

  createFile(filepath: string, buffer: Buffer) {
    return fs.writeFile(filepath, buffer, { flag: 'wx' });
  }

  createWriteStream(filepath: string, options: { flags?: 'w' | 'wx'; mode?: number } = {}): Writable {
    return createWriteStream(filepath, { flags: 'w', flush: true, ...options });
  }

  /** Opens a write stream immediately, recreating the parent folder once on ENOENT before retrying. */
  createWriteStreamInFolder(filepath: string): Writable {
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = openSync(filepath, 'w');
        return createWriteStream(filepath, { fd, flush: true });
      } catch (error) {
        if (errorCodeOf(error) !== 'ENOENT' || attempt > 0) {
          throw error;
        }
        mkdirSync(path.dirname(filepath), { recursive: true });
      }
    }
  }

  createOrOverwriteFile(filepath: string, buffer: Buffer) {
    return fs.writeFile(filepath, buffer, { flag: 'w' });
  }

  overwriteFile(filepath: string, buffer: Buffer) {
    return fs.writeFile(filepath, buffer, { flag: 'r+' });
  }

  rename(source: string, target: string) {
    return fs.rename(source, target);
  }

  utimes(filepath: string, atime: Date, mtime: Date) {
    return fs.utimes(filepath, atime, mtime);
  }

  createZipStream(): ZipDownloadStream {
    const archive = new ZipArchive({ store: true });
    const openInputs = new Set<Readable>();
    let aborted = false;

    const watchInput = (stream: Readable) => {
      openInputs.add(stream);
      stream.once('close', () => openInputs.delete(stream));
      stream.once('error', (error) => archive.destroy(error));
      return stream;
    };

    const cleanupInputs = () => {
      aborted = true;
      for (const stream of openInputs) {
        stream.destroy();
      }
      openInputs.clear();
    };

    archive.once('close', cleanupInputs);
    archive.once('error', cleanupInputs);

    let chain = Promise.resolve();

    const addFile = (input: string | Buffer | Readable, filename: string) => {
      if (aborted || archive.destroyed) {
        if (input instanceof Readable) {
          input.destroy();
        }
        return;
      }

      if (input instanceof Readable) {
        watchInput(input);
      }

      chain = chain
        .then(async () => {
          if (aborted || archive.destroyed) {
            return;
          }

          const stats = typeof input === 'string' ? await this.stat(input) : undefined;
          if (aborted || archive.destroyed) {
            return;
          }

          const payload = typeof input === 'string' ? watchInput(this.createPlainReadStream(input)) : input;
          archive.append(payload, { name: filename, mode: 0o644, date: stats?.mtime });
          if (Buffer.isBuffer(payload)) {
            return;
          }

          await waitForSourceOrArchiveClose(payload, archive);
        })
        .catch((error: unknown) => {
          archive.destroy(error instanceof Error ? error : new Error('Unable to read archive input'));
        });
    };

    const finalize = () => chain.then(() => (aborted || archive.destroyed ? undefined : archive.finalize()));

    return { stream: archive, addFile, finalize };
  }

  createGzip(): PassThrough {
    return createGzip();
  }

  createGunzip(): PassThrough {
    return createGunzip();
  }

  createPlainReadStream(filepath: string): Readable {
    return createReadStream(filepath);
  }

  async createReadStream(filepath: string, mimeType?: string | null): Promise<ReadStreamResponse> {
    const { size } = await fs.stat(filepath);
    await fs.access(filepath, constants.R_OK);
    return {
      stream: createReadStream(filepath),
      length: size,
      type: mimeType || undefined,
    };
  }

  async readFile(filepath: string, options?: ReadOptionsWithBuffer<Buffer>): Promise<Buffer> {
    if (!options) {
      return fs.readFile(filepath);
    }

    const handle = await fs.open(filepath);
    try {
      const { buffer } = await handle.read(options);
      return buffer as Buffer;
    } finally {
      await handle.close();
    }
  }

  /** Opens a file for positional reads returning only the actual bytes read, never zero-padded tails. */
  async openForRandomRead(filepath: string): Promise<{
    size: number;
    read: (position: number, length: number) => Promise<Buffer>;
    close: () => Promise<void>;
  }> {
    const handle = await fs.open(filepath, 'r');
    try {
      const { size } = await handle.stat();
      return {
        size,
        read: async (position: number, length: number) => {
          const buffer = Buffer.alloc(Math.max(0, length));
          try {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            return buffer.subarray(0, bytesRead);
          } catch (error) {
            buffer.fill(0);
            throw error;
          }
        },
        close: () => handle.close(),
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async readJsonFile<T>(filepath: string): Promise<T> {
    const contents = await fs.readFile(filepath, 'utf8');
    return JSON.parse(contents) as T;
  }

  /** Returns the errno code when `fs.access` fails, or null when access is permitted. */
  async accessError(filepath: string, mode: number): Promise<string | null> {
    try {
      await fs.access(filepath, mode);
      return null;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    }
  }

  async checkFileExists(filepath: string, mode = constants.F_OK): Promise<boolean> {
    try {
      await fs.access(filepath, mode);
      return true;
    } catch {
      return false;
    }
  }

  async unlink(file: string) {
    try {
      await fs.unlink(file);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') {
        this.logger.warn(`File ${file} does not exist.`);
      } else {
        throw error;
      }
    }
  }

  /** Deletes a file if present, silently ignoring ENOENT while propagating any other error. */
  async unlinkIfExists(file: string) {
    try {
      await fs.unlink(file);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') {
        throw error;
      }
    }
  }

  /** Creates a unique temporary directory beneath the OS temp directory. */
  mkdtemp(prefix: string): Promise<string> {
    return fs.mkdtemp(path.join(tmpdir(), prefix));
  }

  async unlinkDir(folder: string, options: { recursive?: boolean; force?: boolean }) {
    await fs.rm(folder, { ...options, maxRetries: 5, retryDelay: 100 });
  }

  /** Removes an empty directory; returns false if non-empty, missing, or not a directory. */
  async removeDirIfEmpty(directory: string): Promise<boolean> {
    try {
      await fs.rmdir(directory);
      return true;
    } catch (error) {
      if (IGNORABLE_RMDIR_CODES.has(errorCodeOf(error))) {
        return false;
      }
      throw error;
    }
  }

  async removeEmptyDirs(directory: string, self: boolean = false) {
    const initialStats = await fs.lstat(directory, { bigint: true });
    if (!initialStats.isDirectory()) {
      return;
    }

    const entries = await fs.readdir(directory, { withFileTypes: true });
    const confirmedStats = await fs.lstat(directory, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return;
    });
    if (
      !confirmedStats?.isDirectory() ||
      confirmedStats.dev !== initialStats.dev ||
      confirmedStats.ino !== initialStats.ino
    ) {
      return;
    }

    const childRemovals = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => this.removeEmptyDirs(path.join(directory, entry.name), true));
    await Promise.all(childRemovals);

    if (!self) {
      return;
    }

    const remaining = await fs.readdir(directory);
    if (remaining.length === 0) {
      try {
        await fs.rmdir(directory);
      } catch (error: any) {
        if (error.code !== 'ENOTEMPTY') {
          this.logger.warn(`Attempted to remove directory, but failed: ${error}`);
        }
      }
    }
  }

  /** Ensures `filepath` exists recursively, returning the first created directory path if any. */
  mkdirSync(filepath: string): string | undefined {
    if (!existsSync(filepath)) {
      return mkdirSync(filepath, { recursive: true });
    }
    return undefined;
  }

  existsSync(filepath: string) {
    return existsSync(filepath);
  }

  async checkDiskUsage(folder: string): Promise<DiskUsage> {
    return getDiskUsage(folder);
  }

  /** Sums regular file byte sizes under `folder` without following symlinks; missing roots yield 0. */
  async getFolderBytes(folder: string, concurrency = 16): Promise<number> {
    const measureFile = async (filepath: string): Promise<number> => {
      try {
        return (await fs.lstat(filepath)).size;
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') {
          return 0;
        }
        throw error;
      }
    };

    let totalBytes = 0;
    const stack = [folder];

    while (stack.length > 0) {
      const currentDir = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') {
          continue;
        }
        throw error;
      }

      const regularFiles: string[] = [];
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile()) {
          regularFiles.push(fullPath);
        }
      }

      for (let offset = 0; offset < regularFiles.length; offset += concurrency) {
        const batch = regularFiles.slice(offset, offset + concurrency);
        const sizes = await Promise.all(batch.map((filepath) => measureFile(filepath)));
        totalBytes += sizes.reduce((acc, size) => acc + size, 0);
      }
    }

    return totalBytes;
  }

  /** Depth-first generator yielding all non-directory entries beneath `folder` without following symlinks. */
  async *walkFiles(folder: string): AsyncGenerator<string> {
    const stack = [folder];
    while (stack.length > 0) {
      const currentDir = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          continue;
        }
        throw error;
      }

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else {
          yield fullPath;
        }
      }
    }
  }

  /** Returns the filesystem device id (`stat.dev`) for `filepath`, or null if inaccessible. */
  async getDevice(filepath: string): Promise<number | null> {
    try {
      return (await fs.stat(filepath)).dev;
    } catch {
      return null;
    }
  }

  crawl(crawlOptions: CrawlOptionsDto): Promise<string[]> {
    const { pathsToCrawl, exclusionPatterns, includeHidden } = crawlOptions;
    if (pathsToCrawl.length === 0) {
      return Promise.resolve([]);
    }

    return fastGlob.glob(
      pathsToCrawl.map((root) => this.buildMediaGlob(root)),
      {
        absolute: true,
        caseSensitiveMatch: false,
        onlyFiles: true,
        dot: includeHidden,
        ignore: exclusionPatterns,
        followSymbolicLinks: false,
      },
    );
  }

  async *walk(walkOptions: WalkOptionsDto): AsyncGenerator<string[]> {
    const { pathsToCrawl, exclusionPatterns, includeHidden, includeSidecars, take } = walkOptions;
    if (pathsToCrawl.length === 0) {
      return;
    }

    const stream = fastGlob.globStream(
      pathsToCrawl.map((root) => this.buildMediaGlob(root, includeSidecars)),
      {
        absolute: true,
        caseSensitiveMatch: false,
        onlyFiles: true,
        dot: includeHidden,
        ignore: exclusionPatterns,
        followSymbolicLinks: false,
      },
    );

    let batch: string[] = [];
    for await (const entry of stream) {
      batch.push(entry.toString());
      if (batch.length === take) {
        yield batch;
        batch = [];
      }
    }

    if (batch.length > 0) {
      yield batch;
    }
  }

  /** External library pull-based path walker. */
  walkLibrary(options: LibraryWalkOptions) {
    return walkLibraryPaths(options);
  }

  /** Depth-first traversal yielding regular non-hidden non-symlink file paths in UTF-8 byte order (`COLLATE "C"`). */
  async *walkByteOrder(
    roots: string[],
    options: {
      signal?: AbortSignal;
      onDirectory?: (directory: string, error?: NodeJS.ErrnoException) => void;
    } = {},
  ): AsyncGenerator<string> {
    const topRoots = deduplicateTopRoots(roots);

    const traverse = async function* (directory: string): AsyncGenerator<string> {
      options.signal?.throwIfAborted();

      let entries: Dirent[];
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return;
        }
        if (!options.onDirectory) {
          throw error;
        }
        options.onDirectory(directory, error as NodeJS.ErrnoException);
        return;
      }

      options.onDirectory?.(directory);
      const sortedEntries = entries
        .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
        .sort((left, right) =>
          compareUtf8Bytes(
            left.isDirectory() ? `${left.name}/` : left.name,
            right.isDirectory() ? `${right.name}/` : right.name,
          ),
        );

      for (const entry of sortedEntries) {
        options.signal?.throwIfAborted();
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          yield* traverse(fullPath);
        } else if (entry.isFile()) {
          yield fullPath;
        }
      }
    };

    for (const root of topRoots) {
      yield* traverse(root);
    }
  }

  /** Resumes a sorted depth-first directory walk up to `maxEntries` entries, mutating `cursor` in place. */
  async *walkWithCursor(cursor: StorageWalkCursor, maxEntries: number): AsyncGenerator<string> {
    let seenCount = 0;
    const cachedListings = new Map<string, Dirent[]>();

    while (cursor.length > 0) {
      const frame = cursor.at(-1)!;
      let entries = cachedListings.get(frame.path);

      if (!entries) {
        try {
          entries = await fs.readdir(frame.path, { withFileTypes: true });
          // eslint-disable-next-line unicorn/prefer-simple-sort-comparator
          entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
          cachedListings.set(frame.path, entries);
        } catch (error) {
          if (errorCodeOf(error) !== 'ENOENT') {
            throw error;
          }
          cursor.pop();
          continue;
        }
      }

      let pushedSubdir = false;
      for (const entry of entries) {
        if (frame.after !== undefined && entry.name <= frame.after) {
          continue;
        }
        if (seenCount++ >= maxEntries) {
          return;
        }

        frame.after = entry.name;
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) {
          continue;
        }

        const fullPath = path.join(frame.path, entry.name);
        if (entry.isDirectory()) {
          cursor.push({ path: fullPath });
          pushedSubdir = true;
          break;
        }
        if (entry.isFile()) {
          yield fullPath;
        }
      }

      if (!pushedSubdir) {
        cachedListings.delete(frame.path);
        cursor.pop();
      }
    }
  }

  watch(paths: string[], options: ChokidarOptions, events: Partial<WatchEvents>) {
    const watcher = chokidarWatch(paths, options);

    watcher.on('ready', () => events.onReady?.());
    watcher.on('add', (filepath) => events.onAdd?.(filepath));
    watcher.on('change', (filepath) => events.onChange?.(filepath));
    watcher.on('unlink', (filepath) => events.onUnlink?.(filepath));
    watcher.on('error', (error) => events.onError?.(error as Error));

    return () => watcher.close();
  }

  private buildMediaGlob(rootPath: string, includeSidecars = false): string {
    const escapedRoot = fastGlob
      .escapePath(rootPath)
      .replaceAll('"', '["]')
      .replaceAll("'", "[']")
      .replaceAll('`', '[`]');
    const extensions = includeSidecars
      ? [...mimeTypes.getSupportedFileExtensions(), ...Object.keys(mimeTypes.sidecar)]
      : mimeTypes.getSupportedFileExtensions();
    const extensionPattern = `*{${extensions.join(',')}}`;
    return `${escapedRoot}/**/${extensionPattern}`;
  }
}
