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
  /** Adds the file at a path, or (FL-423) bytes made for the archive, such as a generated details file. */
  addFile: (input: string | Buffer | Readable, filename: string) => void;
  finalize: () => Promise<void>;
}

export interface DiskUsage {
  available: number;
  free: number;
  total: number;
}

/** File flush failures that only mean the mount cannot flush (some FUSE file systems and network shares). */
const FILE_SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);
/** Directory open or flush failures that only mean the platform or mount cannot flush a directory. */
const DIRECTORY_SYNC_UNSUPPORTED = new Set([...FILE_SYNC_UNSUPPORTED, 'EISDIR', 'EPERM', 'EACCES', 'EBADF']);

export type StorageWalkCursor = Array<{ path: string; after?: string }>;

@Injectable()
export class StorageRepository {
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

  /** Flushes a file's contents to disk. A mount that cannot flush is accepted; any other failure (EIO) is thrown. */
  async syncFile(filepath: string): Promise<void> {
    // writable where the file allows it: some network shares flush to their server only through such a handle
    const handle = await fs.open(filepath, 'r+').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') {
        throw error;
      }
      return fs.open(filepath, 'r');
    });
    try {
      await handle.sync();
    } catch (error) {
      if (!FILE_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
    } finally {
      await handle.close();
    }
  }

  /** Flushes a directory's entries to disk, with the same rule for what a mount cannot do. */
  async syncDirectory(directory: string): Promise<void> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(directory, constants.O_RDONLY);
      await handle.sync();
    } catch (error) {
      if (!DIRECTORY_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
    } finally {
      await handle?.close();
    }
  }

  /** A hard link that fails with EEXIST rather than replacing an existing target. */
  link(source: string, target: string) {
    return fs.link(source, target);
  }

  /** Whether `second` is another name (hard link) of the file at `first`; see `isOtherLinkOf` in file-identity. */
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

  /**
   * A write stream on a file opened here and now, rather than on the stream's first write. When the
   * folder is gone by then (the storage template tidies an upload folder it finds empty, and may find
   * one between an upload's `mkdirSync` and its first write), the folder is made again and the open
   * tried once more, so the upload goes ahead instead of failing with ENOENT.
   */
  createWriteStreamInFolder(filepath: string): Writable {
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = openSync(filepath, 'w');
        return createWriteStream(filepath, { fd, flush: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt > 0) {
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
    const inputs = new Set<Readable>();
    const track = (input: Readable) => {
      inputs.add(input);
      input.once('close', () => inputs.delete(input));
      input.once('error', (error) => archive.destroy(error));
      return input;
    };
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      for (const input of inputs) input.destroy();
      inputs.clear();
    };
    archive.once('close', cancel);
    archive.once('error', cancel);

    // archiver pipes an appended stream at once, which starts it (FL-721: a decrypting stream opens
    // its file), so the entry after a stream is added only once that stream is done or the archive is
    // gone. A long list of streamed entries then holds one open at a time, in the order they were added.
    let queue = Promise.resolve();
    const addFile = (input: string | Buffer | Readable, filename: string) => {
      if (cancelled || archive.destroyed) {
        if (input instanceof Readable) input.destroy();
        return;
      }
      if (input instanceof Readable) {
        track(input);
      }
      queue = queue
        .then(async () => {
          if (cancelled || archive.destroyed) return;
          const stats = typeof input === 'string' ? await this.stat(input) : undefined;
          if (cancelled || archive.destroyed) return;
          const source = typeof input === 'string' ? track(this.createPlainReadStream(input)) : input;
          archive.append(source, { name: filename, mode: 0o644, date: stats?.mtime });
          if (Buffer.isBuffer(source)) return;
          return new Promise<void>((resolve) => {
            const done = () => {
              source.off('close', done);
              archive.off('close', done);
              archive.off('error', done);
              resolve();
            };
            source.once('close', done);
            archive.once('close', done);
            archive.once('error', done);
          });
        })
        .catch((error: unknown) => {
          archive.destroy(error instanceof Error ? error : new Error('Unable to read archive input'));
        });
    };

    const finalize = () => queue.then(() => (cancelled || archive.destroyed ? undefined : archive.finalize()));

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
    // read a slice
    if (options) {
      const file = await fs.open(filepath);
      try {
        const { buffer } = await file.read(options);
        return buffer as Buffer;
      } finally {
        await file.close();
      }
    }

    // read everything
    return fs.readFile(filepath);
  }

  /**
   * Positional reads from one open file, for formats read from the end first (a ZIP's central
   * directory). Each read returns exactly the bytes that exist, never a zero-filled tail. The caller
   * closes the handle.
   */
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
    const file = await fs.readFile(filepath, 'utf8');
    return JSON.parse(file) as T;
  }

  /** The `fs.access` error code for `filepath` and `mode`, or null when access is allowed. */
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
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.logger.warn(`File ${file} does not exist.`);
      } else {
        throw error;
      }
    }
  }

  /** Removes a file that need not be there: a missing file is no error, and is not reported; any other failure is. */
  async unlinkIfExists(file: string) {
    try {
      await fs.unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  /** A new, empty folder under the system temporary folder. */
  mkdtemp(prefix: string): Promise<string> {
    return fs.mkdtemp(path.join(tmpdir(), prefix));
  }

  async unlinkDir(folder: string, options: { recursive?: boolean; force?: boolean }) {
    await fs.rm(folder, { ...options, maxRetries: 5, retryDelay: 100 });
  }

  /** Remove the folder when it is empty; false when it is not, or is gone already. */
  async removeDirIfEmpty(directory: string): Promise<boolean> {
    try {
      await fs.rmdir(directory);
      return true;
    } catch (error) {
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        return false;
      }
      throw error;
    }
  }

  async removeEmptyDirs(directory: string, self: boolean = false) {
    // lstat does not follow symlinks (in contrast to stat)
    const stats = await fs.lstat(directory, { bigint: true });
    if (!stats.isDirectory()) {
      return;
    }

    const entries = await fs.readdir(directory, { withFileTypes: true });
    // Do not traverse a replacement reached through the path while its entries were read.
    const current = await fs.lstat(directory, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    if (!current?.isDirectory() || current.dev !== stats.dev || current.ino !== stats.ino) {
      return;
    }
    const children: Promise<void>[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        children.push(this.removeEmptyDirs(path.join(directory, entry.name), true));
      }
    }
    await Promise.all(children);

    if (self) {
      const updated = await fs.readdir(directory);
      if (updated.length === 0) {
        try {
          await fs.rmdir(directory);
        } catch (error: any) {
          if (error.code !== 'ENOTEMPTY') {
            this.logger.warn(`Attempted to remove directory, but failed: ${error}`);
          }
        }
      }
    }
  }

  /** Makes a folder and its missing parents; the first one it had to make, or nothing when it was there. */
  mkdirSync(filepath: string): string | undefined {
    if (!existsSync(filepath)) {
      return mkdirSync(filepath, { recursive: true });
    }
  }

  existsSync(filepath: string) {
    return existsSync(filepath);
  }

  async checkDiskUsage(folder: string): Promise<DiskUsage> {
    return getDiskUsage(folder);
  }

  /**
   * The bytes of every regular file under a folder, symbolic links not followed (FL-79: the
   * nightly analytics collector's generated-file sizes). A missing folder is empty.
   */
  async getFolderBytes(folder: string, concurrency = 16): Promise<number> {
    const sizeOf = async (file: string) => {
      try {
        return (await fs.lstat(file)).size;
      } catch (error: any) {
        // a file removed while the folder is read no longer counts
        if (error?.code === 'ENOENT') {
          return 0;
        }
        throw error;
      }
    };
    let total = 0;
    const pending = [folder];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error: any) {
        if (error?.code === 'ENOENT') {
          continue;
        }
        throw error;
      }
      const files: string[] = [];
      for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          pending.push(entryPath);
        } else if (entry.isFile()) {
          files.push(entryPath);
        }
      }
      // a small, bounded number of lstat calls at once
      for (let index = 0; index < files.length; index += concurrency) {
        const sizes = await Promise.all(files.slice(index, index + concurrency).map((file) => sizeOf(file)));
        total += sizes.reduce((sum, size) => sum + size, 0);
      }
    }
    return total;
  }

  /**
   * Every non-directory entry under `folder`, depth first, symbolic links listed but never followed
   * (FL-44: user deletion checks each file's references before removing it). A missing folder is
   * empty. Matching is exact — unlike `walk`, no glob and no case folding reaches a sibling folder.
   */
  async *walkFiles(folder: string): AsyncGenerator<string> {
    const pending = [folder];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error: any) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          continue;
        }
        throw error;
      }
      for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          pending.push(entryPath);
        } else {
          yield entryPath;
        }
      }
    }
  }

  /** The device a path lives on (`stat.dev`), or null when it cannot be read. */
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

    const globbedPaths = pathsToCrawl.map((path) => this.asGlob(path));

    return fastGlob.glob(globbedPaths, {
      absolute: true,
      caseSensitiveMatch: false,
      onlyFiles: true,
      dot: includeHidden,
      ignore: exclusionPatterns,
      // like `walkLibrary`: a link inside managed storage is never a managed file whose bytes live elsewhere
      followSymbolicLinks: false,
    });
  }

  async *walk(walkOptions: WalkOptionsDto): AsyncGenerator<string[]> {
    const { pathsToCrawl, exclusionPatterns, includeHidden } = walkOptions;
    if (pathsToCrawl.length === 0) {
      return;
    }

    const globbedPaths = pathsToCrawl.map((path) => this.asGlob(path));

    const stream = fastGlob.globStream(globbedPaths, {
      absolute: true,
      caseSensitiveMatch: false,
      onlyFiles: true,
      dot: includeHidden,
      ignore: exclusionPatterns,
      // like `walkLibrary`: a link inside managed storage is never a managed file whose bytes live elsewhere
      followSymbolicLinks: false,
    });

    let batch: string[] = [];
    for await (const value of stream) {
      batch.push(value.toString());
      if (batch.length === walkOptions.take) {
        yield batch;
        batch = [];
      }
    }

    if (batch.length > 0) {
      yield batch;
    }
  }

  /** External-library-only pull traversal; generic glob contracts remain unchanged. */
  walkLibrary(options: LibraryWalkOptions) {
    return walkLibraryPaths(options);
  }

  /**
   * Depth-first traversal yielding regular non-hidden non-symlink file paths in exact UTF-8 byte order
   * (matching PostgreSQL `COLLATE "C"`). Directory entries are sorted by `isDirectory ? name + '/' : name`
   * so subdirectories and files interleave identically to full-path `COLLATE "C"` ordering.
   */
  async *walkByteOrder(
    roots: string[],
    options: {
      signal?: AbortSignal;
      /**
       * Called for every folder read, files in it or not. With `error`, the folder could not be read (EACCES, EIO)
       * and is passed over; without this callback such a folder ends the walk with its error.
       */
      onDirectory?: (directory: string, error?: NodeJS.ErrnoException) => void;
    } = {},
  ): AsyncGenerator<string> {
    const compareUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    const normalizeRoot = (root: string) => {
      const normalized = path.normalize(root).replace(/\/+$/, '');
      return normalized === '' ? '/' : normalized;
    };
    const normalized = [...new Set(roots.filter(Boolean).map((root) => normalizeRoot(root)))].sort((a, b) =>
      compareUtf8(`${a}/`, `${b}/`),
    );
    // Drop any root nested inside an earlier root so every file is yielded once in monotonic order.
    const topRoots: string[] = [];
    for (const root of normalized) {
      if (topRoots.some((parent) => root === parent || root.startsWith(`${parent}/`))) {
        continue;
      }
      topRoots.push(root);
    }

    const walkDir = async function* (directory: string): AsyncGenerator<string> {
      options.signal?.throwIfAborted();
      let entries: Dirent[];
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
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
      const visible = entries.filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink());
      visible.sort((a, b) =>
        compareUtf8(a.isDirectory() ? `${a.name}/` : a.name, b.isDirectory() ? `${b.name}/` : b.name),
      );
      for (const entry of visible) {
        options.signal?.throwIfAborted();
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          yield* walkDir(entryPath);
        } else if (entry.isFile()) {
          yield entryPath;
        }
      }
    };

    for (const root of topRoots) {
      yield* walkDir(root);
    }
  }

  /** Resume a sorted depth-first traversal. The caller persists the mutated cursor between batches. */
  async *walkWithCursor(cursor: StorageWalkCursor, maxEntries: number): AsyncGenerator<string> {
    let visited = 0;
    const directoryEntries = new Map<string, Dirent[]>();
    while (cursor.length > 0) {
      const directory = cursor.at(-1)!;
      let entries = directoryEntries.get(directory.path);
      try {
        if (!entries) {
          entries = await fs.readdir(directory.path, { withFileTypes: true });
          // Keep ordering identical to the cursor's ordinal comparison, including distinct Unicode names.
          // eslint-disable-next-line unicorn/prefer-simple-sort-comparator
          entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          directoryEntries.set(directory.path, entries);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        cursor.pop();
        continue;
      }
      let descended = false;
      for (const entry of entries) {
        if (directory.after !== undefined && entry.name <= directory.after) {
          continue;
        }
        if (visited++ >= maxEntries) {
          return;
        }
        directory.after = entry.name;
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) {
          continue;
        }
        const entryPath = path.join(directory.path, entry.name);
        if (entry.isDirectory()) {
          cursor.push({ path: entryPath });
          descended = true;
          break;
        }
        if (entry.isFile()) {
          yield entryPath;
        }
      }
      if (!descended) {
        directoryEntries.delete(directory.path);
        cursor.pop();
      }
    }
  }

  watch(paths: string[], options: ChokidarOptions, events: Partial<WatchEvents>) {
    const watcher = chokidarWatch(paths, options);

    watcher.on('ready', () => events.onReady?.());
    watcher.on('add', (path) => events.onAdd?.(path));
    watcher.on('change', (path) => events.onChange?.(path));
    watcher.on('unlink', (path) => events.onUnlink?.(path));
    watcher.on('error', (error) => events.onError?.(error as Error));

    return () => watcher.close();
  }

  watchDir = watch; // Native fs.watch without chokidar overhead

  private asGlob(pathToCrawl: string): string {
    const escapedPath = fastGlob
      .escapePath(pathToCrawl)
      .replaceAll('"', '["]')
      .replaceAll("'", "[']")
      .replaceAll('`', '[`]');
    const extensions = `*{${mimeTypes.getSupportedFileExtensions().join(',')}}`;
    return `${escapedPath}/**/${extensions}`;
  }
}
