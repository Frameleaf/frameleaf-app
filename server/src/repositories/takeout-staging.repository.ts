import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { type Dirent, constants, createReadStream, createWriteStream } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform, compose } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createGunzip, createInflateRaw } from 'node:zlib';
import type { TakeoutSource } from 'src/repositories/takeout.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { compareCodeUnits } from 'src/utils/compare.js';
import { getDiskUsage } from 'src/utils/disk-usage.js';
import { tryPromise } from 'src/utils/promise.js';
import { TakeoutTarEntry, TakeoutTarError, readTakeoutTar } from 'src/utils/takeout-tar.js';
import {
  TAKEOUT_ZIP_MAX_DIRECTORY_BYTES,
  TakeoutZipEntry,
  TakeoutZipSource,
  readTakeoutZipDirectory,
  takeoutZipDataOffset,
} from 'src/utils/takeout-zip.js';
import { isTakeoutExportFolder, takeoutFolderArchiveKind } from 'src/utils/takeout.js';

/** Upload chunk size the web client uses and the server accepts at most. */
export const TAKEOUT_CHUNK_BYTES = 8 * 1024 * 1024;
/** Space left free on the staging volume, beyond what a file or archive needs. */
export const TAKEOUT_STAGING_RESERVE_BYTES = 1024 * 1024 * 1024;
/** Sidecars larger than this are not Takeout photo metadata and are not read. */
export const TAKEOUT_SIDECAR_MAX_BYTES = 4 * 1024 * 1024;
/**
 * FL-1045: a Flickr `photo_<id>.json` (long descriptions, many comments) or `albums.json` (a big
 * account's album list) can be far larger than a Google Photos sidecar; still bounded, as it is read whole.
 */
export const TAKEOUT_FLICKR_SIDECAR_MAX_BYTES = 64 * 1024 * 1024;
/**
 * FL-1048: a chat's own file is read whole, so it has a ceiling too. A chat past it (well over a
 * hundred thousand messages) still has its photos and videos imported, without the chat's dates.
 */
export const TAKEOUT_CHAT_FILE_MAX_BYTES = 64 * 1024 * 1024;

/** A problem the owner can act on (the archive differs, the offset is wrong); the service answers 400. */
export class TakeoutStagingError extends Error {}

export type StagedDigest = { size: number; checksum: Buffer; legacyChecksum: Buffer };

/** A file `walk` found, with the device and inode it saw so a later open can prove it is the same file. */
export type WalkedFile = { filePath: string; size: number; dev: number; ino: number };

/** What a folder holds for a Google Photos import: archives by kind, their bytes, or an unpacked export. */
export type TakeoutFolderContents = { zip: number; tgz: number; bytes: number; unpacked: boolean };

export type OpenArchive = { handle: FileHandle; source: TakeoutZipSource; close: () => Promise<void> };

/** What a path below `root` starts with: `/mnt/a/`, or just `/` below the top of the disk. */
const below = (root: string) => (root.endsWith(path.sep) ? root : root + path.sep);

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** No read is larger than an archive's central directory may be; chunks are far smaller. */
const READ_RANGE_MAX_BYTES = TAKEOUT_ZIP_MAX_DIRECTORY_BYTES;

const readRange = async (handle: FileHandle, position: number, length: number): Promise<Buffer> => {
  if (!Number.isSafeInteger(length) || length < 0 || length > READ_RANGE_MAX_BYTES) {
    throw new TakeoutStagingError('A read from the archive is larger than an import needs');
  }
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
};

/** Counts, hashes both digests and refuses more bytes than were declared, as the bytes pass. */
const digesting = (declared: number, onProgress?: (bytes: number) => void) => {
  const sha256 = createHash('sha256');
  const sha1 = createHash('sha1');
  let size = 0;
  let crc = 0;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > declared) {
        callback(new TakeoutStagingError('A file holds more data than its archive declared'));
        return;
      }
      sha256.update(chunk);
      sha1.update(chunk);
      crc = crc32(chunk, crc);
      onProgress?.(size);
      callback(null, chunk);
    },
  });
  return {
    transform,
    result: () => ({ size, crc, checksum: sha256.digest(), legacyChecksum: sha1.digest() }),
  };
};

/**
 * The filesystem side of Google Photos imports (FL-65).
 *
 * Staged copies live under `<media>/takeout/<owner>/<import>/` with opaque generated names: an
 * archive as `<source id>.zip`, each extracted or copied file as its file id. No name from an
 * archive or a selected directory is ever used as a destination path. A server directory can only be
 * read when it lies under the built-in Imports folder or a root the operator configured (`FRAMELEAF_IMPORT_ROOTS`), and
 * it is walked without following links.
 */
@Injectable()
export class TakeoutStagingRepository {
  root() {
    return path.resolve(StorageCore.getMediaLocation(), 'takeout');
  }

  directory(ownerId: string, importId: string) {
    if (!UUID.test(ownerId) || !UUID.test(importId)) {
      throw new Error('Invalid staging identity');
    }
    return path.join(this.root(), ownerId, importId);
  }

  async prepare(ownerId: string, importId: string) {
    const directory = this.directory(ownerId, importId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  }

  async removeImport(ownerId: string, importId: string) {
    await rm(this.directory(ownerId, importId), { recursive: true, force: true });
  }

  async removeOwner(ownerId: string) {
    if (!UUID.test(ownerId)) {
      throw new Error('Invalid staging owner');
    }
    await rm(path.join(this.root(), ownerId), { recursive: true, force: true });
  }

  /**
   * Remove what no import owns any more: the folder of an import whose row is gone (a delete that
   * stopped before its files were removed), and `.part` files last written before `partBefore`,
   * which a crash left half-written. Staged copies of an import that still exists are never touched.
   * `existing` answers which of the import ids it is given still have a row.
   */
  async sweep(
    existing: (importIds: string[]) => Promise<string[]>,
    partBefore: number,
  ): Promise<{ imports: number; parts: number }> {
    const list = (directory: string) => readdir(directory, { withFileTypes: true }).catch(() => [] as Dirent[]);
    const folders: Array<{ id: string; directory: string }> = [];
    for (const owner of await list(this.root())) {
      if (!owner.isDirectory() || !UUID.test(owner.name)) {
        continue;
      }
      for (const entry of await list(path.join(this.root(), owner.name))) {
        if (entry.isDirectory() && UUID.test(entry.name)) {
          folders.push({ id: entry.name.toLowerCase(), directory: path.join(this.root(), owner.name, entry.name) });
        }
      }
    }
    const removed = { imports: 0, parts: 0 };
    if (folders.length === 0) {
      return removed;
    }
    const known = new Set((await existing(folders.map(({ id }) => id))).map((id) => id.toLowerCase()));
    for (const { id, directory } of folders) {
      if (!known.has(id)) {
        await rm(directory, { recursive: true, force: true });
        removed.imports++;
        continue;
      }
      for (const entry of await list(directory)) {
        const filePath = path.join(directory, entry.name);
        // A file that went away since the listing has no time and is left alone.
        const written =
          entry.isFile() && entry.name.endsWith('.part') ? await lstat(filePath).catch(() => {}) : undefined;
        if (written && written.mtimeMs < partBefore) {
          await rm(filePath, { force: true });
          removed.parts++;
        }
      }
    }
    return removed;
  }

  /** Bytes an unprivileged process may still write to the volume holding `directory`. */
  async freeBytes(directory: string) {
    const stats = await getDiskUsage(directory);
    return stats.available;
  }

  async remove(filePath: string) {
    await rm(filePath, { force: true });
  }

  /* ------------------------------------------------------------------ */
  /* Server directories                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * Resolve a directory the administrator picked: `relative` inside the configured root `root`. The
   * result must exist, be a real directory reached without a link, stay inside the root, and not
   * overlap the library's own storage. Throws `TakeoutStagingError` otherwise.
   */
  async resolveDirectory(root: string, relative: string): Promise<string> {
    const resolved = await this.resolveInsideRoot(root, relative);
    // The built-in Imports folder lies in the media location on purpose and is never crawled into the library.
    const imports = await realpath(StorageCore.getImportsFolder()).catch(() => {});
    if (imports && (resolved === imports || resolved.startsWith(imports + path.sep))) {
      return resolved;
    }
    const storage = await realpath(StorageCore.getMediaLocation());
    if (resolved === storage || storage.startsWith(resolved + path.sep) || resolved.startsWith(storage + path.sep)) {
      throw new TakeoutStagingError('Choose a folder outside the library’s own storage');
    }
    return resolved;
  }

  /**
   * A directory of a permitted root for the administrator's folder chooser: what it holds, and the
   * folders directly inside it with what each of those holds. Hidden folders and links are left out.
   * Only one level below is read, so a large tree stays quick to browse.
   */
  async listFolder(
    root: string,
    relative: string,
  ): Promise<{ here: TakeoutFolderContents; folders: Array<TakeoutFolderContents & { name: string }> }> {
    const directory = await this.resolveInsideRoot(root, relative);
    const entries = await readdir(directory, { withFileTypes: true });
    const folders = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    return {
      here: await this.folderContents(directory, entries),
      folders: await Promise.all(
        folders.map(async (name) => {
          const child = path.join(directory, name);
          // A folder the server cannot read is listed as holding nothing.
          const childEntries = await readdir(child, { withFileTypes: true }).catch(() => []);
          const contents = await this.folderContents(child, childEntries);
          return { name, ...contents, unpacked: contents.unpacked || isTakeoutExportFolder(name) };
        }),
      ),
    };
  }

  private async folderContents(directory: string, entries: Dirent[]): Promise<TakeoutFolderContents> {
    const contents = { zip: 0, tgz: 0, bytes: 0, unpacked: false };
    for (const entry of entries) {
      if (entry.isDirectory() && isTakeoutExportFolder(entry.name)) {
        contents.unpacked = true;
      }
      const kind = entry.isFile() ? takeoutFolderArchiveKind(entry.name) : undefined;
      if (kind) {
        contents[kind]++;
        contents.bytes += (await lstat(path.join(directory, entry.name)).catch(() => ({ size: 0 }))).size;
      }
    }
    return contents;
  }

  /** `relative` inside `root`: an existing real directory, reached without a link. */
  private async resolveInsideRoot(root: string, relative: string): Promise<string> {
    if (relative.includes('\0') || path.isAbsolute(relative)) {
      throw new TakeoutStagingError('Choose a folder inside the permitted import location');
    }
    const realRoot = await realpath(root).catch(() => {
      throw new TakeoutStagingError('The permitted import location is not available on the server');
    });
    const candidate = path.resolve(realRoot, relative || '.');
    if (candidate !== realRoot && !candidate.startsWith(below(realRoot))) {
      throw new TakeoutStagingError('Choose a folder inside the permitted import location');
    }
    const info = await lstat(candidate).catch(() => {
      throw new TakeoutStagingError('That folder does not exist on the server');
    });
    if (!info.isDirectory()) {
      throw new TakeoutStagingError('Choose an existing folder, not a file or a link');
    }
    const resolved = await realpath(candidate);
    if (resolved !== candidate) {
      throw new TakeoutStagingError('Choose a folder that is not reached through a link');
    }
    return resolved;
  }

  /** The folder still lies inside one of the permitted roots (they may have changed since it was chosen). */
  async isInsideRoots(directory: string, roots: readonly string[]): Promise<boolean> {
    for (const root of roots) {
      const realRoot = await realpath(root).catch(() => {});
      if (realRoot && (directory === realRoot || directory.startsWith(below(realRoot)))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Every regular file below a selected directory, depth first, as `(entry name, absolute path,
   * size, modified time)`. Links are refused, not followed; a directory that changed into a link
   * since it was selected stops the walk.
   */
  async *walk(
    directory: string,
    signal: AbortSignal,
  ): AsyncGenerator<{
    entryName: string;
    filePath: string;
    size: number;
    modifiedAt: Date;
    link: boolean;
    /** Device and inode the walk saw, so the read can prove it opened the same file. */
    dev: number;
    ino: number;
  }> {
    const pending: Array<{ directory: string; prefix: string }> = [{ directory, prefix: '' }];
    while (pending.length > 0) {
      signal.throwIfAborted();
      const next = pending.pop()!;
      if ((await realpath(next.directory)) !== next.directory) {
        throw new TakeoutStagingError('The selected folder changed on the server; select it again');
      }
      const entries = await readdir(next.directory, { withFileTypes: true });
      entries.sort((a, b) => compareCodeUnits(b.name, a.name));
      for (const entry of entries) {
        signal.throwIfAborted();
        const filePath = path.join(next.directory, entry.name);
        const entryName = next.prefix + entry.name;
        if (entry.isSymbolicLink()) {
          yield { entryName, filePath, size: 0, modifiedAt: new Date(0), link: true, dev: 0, ino: 0 };
          continue;
        }
        if (entry.isDirectory()) {
          pending.push({ directory: filePath, prefix: `${entryName}/` });
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        const info = await lstat(filePath);
        yield {
          entryName,
          filePath,
          size: info.size,
          modifiedAt: info.mtime,
          link: false,
          dev: info.dev,
          ino: info.ino,
        };
      }
    }
  }

  /**
   * Copy one file from a selected directory into staging, hashing it as it goes. The source is
   * reopened by its real path and must still be the plain file inside the directory that was walked.
   */
  async stageFile(
    directory: string,
    file: WalkedFile,
    destination: string,
    signal: AbortSignal,
  ): Promise<StagedDigest> {
    const handle = await this.openFolderFile(directory, file);
    const stream = handle.createReadStream({ autoClose: true });
    try {
      return await this.writeStaged(() => Promise.resolve(stream), file.size, destination, signal);
    } finally {
      // Closes the handle whether or not the copy got as far as reading it.
      stream.destroy();
    }
  }

  /**
   * Open a file found by `walk`. It is reopened by its real path and must still be the plain file
   * inside the directory that was walked. The caller closes the handle.
   */
  async openFolderFile(directory: string, file: WalkedFile): Promise<FileHandle> {
    const { filePath } = file;
    const actual = await realpath(filePath);
    if (actual !== filePath || !actual.startsWith(directory + path.sep)) {
      throw new TakeoutStagingError('A file changed into a link while it was being read');
    }
    // Opened without following a link, and checked on the open handle, so the file cannot be
    // swapped for a link between the check above and the read. O_NONBLOCK: a file swapped for a FIFO
    // would otherwise hold the open until a writer appears; it is refused as not a plain file below.
    const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
      throw new TakeoutStagingError('A file changed into a link while it was being read');
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new TakeoutStagingError('Only plain files can be imported from a server folder');
      }
      // The same file the walk found: a parent folder swapped for a link since then leads elsewhere.
      if (info.dev !== file.dev || info.ino !== file.ino) {
        throw new TakeoutStagingError('A file changed while it was being read');
      }
    } catch (error) {
      await handle.close();
      throw error;
    }
    return handle;
  }

  /* ------------------------------------------------------------------ */
  /* Archives                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Append an uploaded chunk at `offset`. A chunk entirely before the current offset is compared
   * with what is staged instead, so a retried request is harmless and a different archive is caught.
   * Returns the new staged length.
   */
  async writeChunk(source: TakeoutSource, offset: number, bytes: Buffer): Promise<number> {
    if (bytes.length === 0 || bytes.length > TAKEOUT_CHUNK_BYTES || offset + bytes.length > source.size) {
      throw new TakeoutStagingError('An upload chunk must hold 1 byte to 8 MiB and fit the archive’s size');
    }
    const file = await open(source.path, 'r+').catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || source.received !== 0) {
        throw error;
      }
      await mkdir(path.dirname(source.path), { recursive: true, mode: 0o700 });
      return open(source.path, 'wx+', 0o600);
    });
    try {
      if (offset < source.received && offset + bytes.length <= source.received) {
        const existing = await readRange(file, offset, bytes.length);
        if (existing.length !== bytes.length || !existing.equals(bytes)) {
          throw new TakeoutStagingError('This is not the archive that was being uploaded');
        }
        return source.received;
      }
      if (offset !== source.received) {
        throw new TakeoutStagingError(`Resume this archive at byte ${source.received}`);
      }
      let written = 0;
      while (written < bytes.length) {
        const result = await file.write(bytes, written, bytes.length - written, offset + written);
        if (!result.bytesWritten) {
          throw new Error('Archive staging stopped writing');
        }
        written += result.bytesWritten;
      }
      await file.truncate(offset + bytes.length);
      await file.sync();
      return offset + bytes.length;
    } finally {
      await file.close();
    }
  }

  /** Compare a range the browser is about to resume after with what is staged. */
  async verifyChunk(source: TakeoutSource, offset: number, size: number, sha256: string) {
    if (offset + size > source.received) {
      throw new TakeoutStagingError('That part of the archive has not been uploaded yet');
    }
    const file = await open(source.path, 'r');
    try {
      const bytes = await readRange(file, offset, size);
      if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new TakeoutStagingError(
          'The selected archive differs from the one being uploaded. Select the original archive to resume.',
        );
      }
    } finally {
      await file.close();
    }
  }

  /** Open a staged archive for reading its directory and entries. The caller closes it. */
  async openArchive(archivePath: string): Promise<OpenArchive> {
    return this.archiveOf(await open(archivePath, 'r'));
  }

  /** Open a ZIP archive found by `walk` in a server folder, read where it is. The caller closes it. */
  async openFolderArchive(directory: string, file: WalkedFile): Promise<OpenArchive> {
    return this.archiveOf(await this.openFolderFile(directory, file));
  }

  private async archiveOf(handle: FileHandle): Promise<OpenArchive> {
    try {
      const { size } = await handle.stat();
      return {
        handle,
        source: {
          size,
          read: (position, length) => readRange(handle, position, Math.max(0, length)),
        },
        close: () => handle.close(),
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  readArchiveDirectory(source: TakeoutZipSource): Promise<TakeoutZipEntry[]> {
    return readTakeoutZipDirectory(source);
  }

  /**
   * Extract one archive entry into staging, inflating as a stream. The byte count must equal the
   * declared size and the CRC must match, or the partial copy is removed and the entry refused.
   */
  async stageArchiveEntry(
    archive: OpenArchive,
    entry: TakeoutZipEntry,
    destination: string,
    signal: AbortSignal,
  ): Promise<StagedDigest> {
    const start = await takeoutZipDataOffset(archive.source, entry);
    const openEntryNow = (): Readable => {
      const raw =
        entry.compressedSize === 0
          ? Readable.from([])
          : archive.handle.createReadStream({ start, end: start + entry.compressedSize - 1, autoClose: false });
      if (entry.compression === 'store') {
        return raw;
      }
      return compose(raw, createInflateRaw());
    };
    // Deferred like an async function, so a synchronous failure to open still arrives as a rejection.
    const openEntry = () => tryPromise(openEntryNow);
    return this.writeStaged(openEntry, entry.uncompressedSize, destination, signal, entry.crc32);
  }

  /**
   * The entries of a `.tgz` archive found by `walk` in a server folder, read in order where it is.
   * Stage each with `stageTarEntry` before asking for the next one; the handle closes when the
   * iteration ends.
   */
  async *readFolderTar(directory: string, file: WalkedFile): AsyncGenerator<TakeoutTarEntry> {
    const handle = await this.openFolderFile(directory, file);
    try {
      yield* readTakeoutTar(compose(handle.createReadStream({ autoClose: false }), createGunzip()));
    } catch (error) {
      // A file that is not gzip, or is cut short, fails in zlib.
      if ((error as NodeJS.ErrnoException)?.code?.startsWith('Z_')) {
        throw new TakeoutTarError(`The archive is damaged or is not a .tgz archive: ${(error as Error).message}`);
      }
      throw error;
    } finally {
      await handle.close();
    }
  }

  stageTarEntry(entry: TakeoutTarEntry, destination: string, signal: AbortSignal): Promise<StagedDigest> {
    return this.writeStaged(() => tryPromise(() => entry.body()), entry.size, destination, signal);
  }

  /** Read a staged sidecar as JSON; undefined for anything that is not readable JSON of a sane size. */
  async readSidecar(filePath: string, maxBytes = TAKEOUT_SIDECAR_MAX_BYTES): Promise<unknown> {
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.size > maxBytes) {
        return undefined;
      }
      return JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
      return undefined;
    }
  }

  /**
   * FL-1048: a staged chat file (`_chat.txt`, `result.json`) as text, without a byte order mark;
   * undefined for anything that is not a readable file of at most `maxBytes`.
   */
  async readStagedText(filePath: string, maxBytes: number): Promise<string | undefined> {
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.size > maxBytes) {
        return undefined;
      }
      return (await readFile(filePath, 'utf8')).replace(/^\u{FEFF}/u, '');
    } catch {
      return undefined;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Import                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Copy a staged file to its place in the library's upload folder. The copy is hashed as it is
   * written and must match what the scan recorded; the staged file is left untouched until the
   * caller removes it. The destination must not exist yet.
   */
  async copyToLibrary(
    /** The staged file, or a handle already opened on it (read from where it is, never reopened by name). */
    staged: string | FileHandle,
    declared: number,
    destination: string,
    signal: AbortSignal,
    onCreated: () => Promise<void>,
  ): Promise<StagedDigest> {
    await mkdir(path.dirname(destination), { recursive: true });
    const digest = digesting(declared);
    // Cleanup owns the destination only after this exclusive create succeeds.
    const output = await open(destination, 'wx', 0o600);
    try {
      await onCreated();
      const input =
        typeof staged === 'string' ? createReadStream(staged) : staged.createReadStream({ autoClose: false, start: 0 });
      await pipeline(input, digest.transform, output.createWriteStream({ autoClose: true }), {
        signal,
      });
    } catch (error) {
      await output.close();
      await rm(destination, { force: true });
      throw error;
    }
    const { size, checksum, legacyChecksum } = digest.result();
    if (size !== declared) {
      await rm(destination, { force: true });
      throw new TakeoutStagingError('A staged file changed after it was scanned');
    }
    return { size, checksum, legacyChecksum };
  }

  /**
   * FL-920: download a remote file into staging, hashing it as it arrives. An attempt that stopped
   * part-way leaves its `.part` file; the next attempt hashes what is there and asks the source for the
   * rest (`openAt(start)`), so a large file is not fetched twice. The file takes its name only when all
   * `declared` bytes are in.
   */
  async stageRemote(
    openAt: (start: number) => Promise<Readable>,
    declared: number,
    destination: string,
    signal: AbortSignal,
  ): Promise<StagedDigest> {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = `${destination}.part`;
    const sha256 = createHash('sha256');
    const sha1 = createHash('sha1');
    let size = 0;
    const kept = await lstat(temporary).catch(() => {});
    const resuming = !!kept && kept.isFile() && kept.size <= declared;
    if (resuming) {
      for await (const chunk of createReadStream(temporary, { signal })) {
        sha256.update(chunk as Buffer);
        sha1.update(chunk as Buffer);
        size += (chunk as Buffer).length;
      }
    } else {
      await rm(temporary, { force: true });
    }
    if (size < declared || !resuming) {
      const counting = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > declared) {
            callback(new TakeoutStagingError('The file is larger than its source said'));
            return;
          }
          sha256.update(chunk);
          sha1.update(chunk);
          callback(null, chunk);
        },
      });
      try {
        await pipeline(await openAt(size), counting, createWriteStream(temporary, { mode: 0o600, flags: 'a' }), {
          signal,
        });
      } catch (error) {
        if (error instanceof TakeoutStagingError) {
          // What was written cannot be the file the scan saw; the next attempt starts again.
          await rm(temporary, { force: true });
        }
        throw error;
      }
    }
    if (size !== declared) {
      throw new TakeoutStagingError('The download stopped before the whole file arrived');
    }
    await rename(temporary, destination);
    return { size, checksum: sha256.digest(), legacyChecksum: sha1.digest() };
  }

  /**
   * Stream `openSource()` into `destination` through a temporary file, renamed into place only when the
   * whole file arrived intact, so a crash never leaves a half-written file under a recorded name.
   */
  private async writeStaged(
    openSource: () => Promise<Readable>,
    declared: number,
    destination: string,
    signal: AbortSignal,
    expectedCrc?: number,
  ): Promise<StagedDigest> {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = `${destination}.part`;
    const digest = digesting(declared);
    try {
      await pipeline(await openSource(), digest.transform, createWriteStream(temporary, { mode: 0o600, flags: 'w' }), {
        signal,
      });
      const { size, crc, checksum, legacyChecksum } = digest.result();
      if (size !== declared || (expectedCrc !== undefined && crc !== expectedCrc)) {
        throw new TakeoutStagingError('An archive entry is damaged');
      }
      await rename(temporary, destination);
      return { size, checksum, legacyChecksum };
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
