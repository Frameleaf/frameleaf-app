import { LOCKED_MAGIC } from '@frameleaf/locked-crypto';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Source, SourceEntry } from '@frameleaf/backup-core';
import { treeKey } from 'src/utils/cloud-backup-catalog.js';
import { jxlRecompress } from 'src/utils/cloud-backup-jxl.js';
import { compareCodeUnits } from 'src/utils/compare.js';

/** One file a backup run offers to the engine. */
export type BackupSourceFile = {
  /** Where it sits in the snapshot. */
  treePath: readonly string[];
  /** Where it is on this server. */
  path: string;
  /** The content, when it is not the file's bytes as they are (the dump is stored uncompressed). */
  open?: () => AsyncIterable<Uint8Array>;
  /**
   * The content's length, when `open` gives something other than the file's bytes and the length is
   * already known. When omitted with `open`, the length is measured inline during the single read pass.
   */
  size?: number;
  /**
   * A part of the backup this server makes itself (the dump, the catalog). The engine leaves a file it
   * cannot read out of the snapshot and carries on; without one of these the snapshot is not a backup, so
   * failing to read it stops the run.
   */
  required?: boolean;
  /**
   * FL-1033: store this file as lossless JPEG XL when it is a JPEG that turns back into itself exactly;
   * otherwise it is stored as it is. Not with `open`.
   */
  recompress?: boolean;
};

/** A top-level folder of the snapshot. `files` may be made only when the engine gets to the folder. */
export type BackupSourceFolder = {
  name: string;
  files: Iterable<BackupSourceFile> | (() => Promise<Iterable<BackupSourceFile>>);
};

type StoredSourceFile = Omit<BackupSourceFile, 'treePath'>;
type Folder = { folders: Set<string>; files: Map<string, StoredSourceFile> };

/** Files looked at together when a folder is listed. */
const STAT_BATCH = 32;
const LOCKED_HEAD = Buffer.from(LOCKED_MAGIC, 'latin1');

/**
 * What a cloud backup run gives the engine to back up (FL-1676): not a folder on disk but the files the
 * run decided on, each at its place in the snapshot (see `cloud-backup-catalog.ts`). The engine walks it
 * like a file system, in the order the top-level folders were given, so the catalog can be made last, from
 * what the run saw of every file before it.
 *
 * While the engine reads, this keeps what the catalog needs: each file's size and time when its folder was
 * listed, the SHA-256 of everything that was read, and which files were not there. A file the engine takes
 * from the previous backup without reading it has no hash here; the run takes that from the previous catalog.
 *
 * ponytail: the whole list of files is held in memory, a few hundred bytes each. Past a few million files
 * this wants a table on disk (`node:sqlite`) instead.
 */
export class BackupSource implements Source {
  /** Size and modification time (ms) of every file that was there when its folder was listed, by tree key. */
  readonly listed = new Map<string, { size: number; mtime: number }>();
  /**
   * What each file that was read to its end hashed to, by tree key. `stored` (FL-1033) is there when the
   * engine was given the file's JPEG XL instead: `sha256` and `size` are then still the file's own.
   */
  readonly hashed = new Map<
    string,
    { sha256: string; size: number; sealed: boolean; stored?: { sha256: string; size: number } }
  >();
  /** Files the engine started to read. One of these without a hash could not be read to its end. */
  readonly opened = new Set<string>();
  /** Files that were gone when their folder was listed, by tree key. */
  readonly missing = new Set<string>();

  private folders = new Map<string, Folder>();
  private pending = new Map<string, () => Promise<Iterable<BackupSourceFile>>>();
  private streamedEntries = new Map<string, SourceEntry>();
  private top: string[] = [];

  /**
   * `fail` stops the run. The engine treats a folder it cannot list as a problem to report and carries
   * on, which is right for a folder on disk and wrong for a part of the backup this server must make itself:
   * a snapshot without its catalog must never be written.
   */
  constructor(
    folders: readonly BackupSourceFolder[],
    private fail: (error: unknown) => void,
    /** FL-1033: where a JPEG XL is made, a folder the caller clears. */
    private jxlScratch?: string,
  ) {
    for (const { name, files } of folders) {
      if (this.top.includes(name)) {
        throw new Error(`A snapshot folder is given twice: ${name}`);
      }
      if (typeof files === 'function') {
        this.top.push(name);
        this.pending.set(name, files);
      } else if (this.add(name, files) > 0) {
        this.top.push(name);
      }
    }
  }

  /** Frees the virtual folder tree once all preceding top-level folders have been walked. */
  releaseTree(): void {
    this.folders.clear();
    this.streamedEntries.clear();
  }

  /** The engine goes through everything again: what the first time found no longer counts. */
  restart(): void {
    this.listed.clear();
    this.hashed.clear();
    this.opened.clear();
    this.missing.clear();
    this.streamedEntries.clear();
  }

  private add(top: string, files: Iterable<BackupSourceFile>): number {
    let added = 0;
    for (const file of files) {
      if (file.treePath[0] !== top || file.treePath.length < 2) {
        throw new Error(`A file does not belong in the snapshot folder ${top}`);
      }
      for (let depth = 1; depth < file.treePath.length; depth++) {
        const key = treeKey(file.treePath.slice(0, depth));
        let folder = this.folders.get(key);
        if (!folder) {
          folder = { folders: new Set(), files: new Map() };
          this.folders.set(key, folder);
        }
        const name = file.treePath[depth];
        if (depth === file.treePath.length - 1) {
          // The same file listed for two items (a path two rows name) is stored once.
          // Drop `treePath` here so millions of path-segment arrays are not retained across the run.
          folder.files.set(name, {
            path: file.path,
            open: file.open,
            size: file.size,
            required: file.required,
            recompress: file.recompress,
          });
        } else {
          folder.folders.add(name);
        }
      }
      added++;
    }
    return added;
  }

  private async folder(path: string[]): Promise<Folder> {
    const make = this.pending.get(path[0]);
    if (make) {
      try {
        this.add(path[0], await make());
      } catch (error) {
        this.fail(error);
        throw error;
      }
      this.pending.delete(path[0]);
    }
    const folder = this.folders.get(treeKey(path));
    if (!folder) {
      throw new Error('No such folder in this backup run');
    }
    return folder;
  }

  async list(path: string[]): Promise<SourceEntry[]> {
    const virtual = (name: string): SourceEntry => ({
      name,
      type: 'dir',
      mode: 0o755,
      uid: 0,
      gid: 0,
      mtime: 0,
      size: 0,
    });
    if (path.length === 0) {
      return this.top.map((name) => virtual(name));
    }
    const folder = await this.folder(path);
    const entries: SourceEntry[] = [...folder.folders].toSorted(compareCodeUnits).map((name) => virtual(name));
    const files = [...folder.files].toSorted(([a], [b]) => compareCodeUnits(a, b));
    for (let at = 0; at < files.length; at += STAT_BATCH) {
      const looked = await Promise.all(
        files.slice(at, at + STAT_BATCH).map(async ([name, file]): Promise<SourceEntry | null> => {
          const key = treeKey([...path, name]);
          try {
            // Followed, as the library follows it: an original may be a link into another drive.
            const info = await stat(file.path);
            if (!info.isFile()) {
              if (file.required) {
                const error = new Error('This is not a file');
                this.fail(error);
                throw error;
              }
              return { ...virtual(name), type: 'file', unreadable: 'This is not a file' };
            }
            const recompress = file.recompress === true && file.open === undefined;
            const dynamicSize = recompress || (file.open !== undefined && file.size === undefined);
            // Sentinel -1 ensures an unmeasured stream is never reused as unchanged, and is updated to
            // the exact streamed byte count when `read()` completes so the post-read check does not re-read.
            const size = file.size ?? (dynamicSize ? -1 : info.size);
            const mtime = Math.floor(info.mtimeMs);
            // FL-1033: what is stored of a recompressed file is not its size on disk, so the catalog is
            // given the size on disk and the engine a key that says when the file has not changed.
            this.listed.set(key, { size: recompress ? info.size : size, mtime });
            const entry: SourceEntry = {
              name,
              type: 'file',
              mode: info.mode & 0o7777,
              uid: info.uid,
              gid: info.gid,
              mtime,
              size,
              ...(recompress && { key: `jxl1:${info.size}:${mtime}` }),
            };
            if (dynamicSize) {
              this.streamedEntries.set(key, entry);
            }
            return entry;
          } catch (error) {
            if (file.required) {
              this.fail(error);
              throw error;
            }
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              this.missing.add(key);
              return null;
            }
            return { ...virtual(name), type: 'file', unreadable: (error as Error).message };
          }
        }),
      );
      entries.push(...looked.filter((entry): entry is SourceEntry => entry !== null));
    }
    return entries;
  }

  read(path: string[]): AsyncIterable<Uint8Array> {
    const file = this.folders.get(treeKey(path.slice(0, -1)))?.files.get(path.at(-1) ?? '');
    if (!file) {
      throw new Error('No such file in this backup run');
    }
    const key = treeKey(path);
    // A second read of a file that changed size replaces what the first one found, whatever it ends in.
    this.opened.add(key);
    this.hashed.delete(key);
    const { hashed, listed, streamedEntries, fail, jxlScratch } = this;
    const plain = file.open ?? (() => createReadStream(file.path, { highWaterMark: 1024 * 1024 }));
    return (async function* () {
      // FL-1033: null whenever the JPEG XL is not proven to turn back into this very file
      const recon = file.recompress && !file.open ? await jxlRecompress(file.path, jxlScratch) : null;
      const content = recon ? () => createReadStream(recon.path, { highWaterMark: 1024 * 1024 }) : plain;
      const hash = createHash('sha256');
      let size = 0;
      // FL-738: whether what was stored is an encrypted Locked file, from the bytes read, not the file later
      let head = Buffer.alloc(0);
      try {
        for await (const part of content()) {
          hash.update(part);
          if (head.length < LOCKED_HEAD.length) {
            head = Buffer.concat([head, Buffer.from(part).subarray(0, LOCKED_HEAD.length - head.length)]);
          }
          size += part.length;
          yield part;
        }
      } catch (error) {
        if (file.required) {
          fail(error);
        }
        throw error;
      } finally {
        await recon?.cleanup();
      }
      const read = { sha256: hash.digest('hex'), size };
      hashed.set(
        key,
        recon ? { ...recon.original, sealed: false, stored: read } : { ...read, sealed: head.equals(LOCKED_HEAD) },
      );
      const streamedEntry = streamedEntries.get(key);
      if (streamedEntry) {
        streamedEntry.size = size;
        const prior = listed.get(key);
        if (prior && !file.recompress) {
          listed.set(key, { size, mtime: prior.mtime });
        }
        streamedEntries.delete(key);
      }
    })();
  }
}
