import { chunkStream } from './chunker.js';
import { blobId } from './keys.js';
import { PackWriter, type Repository, type Snapshot, checkSnapshotId } from './repository.js';
import { type Entry, type Source, type SourceEntry, encodeTree, safeName } from './tree.js';

/** A file's chunk ids sit in its folder's tree up to this many; beyond it they move into list blobs. */
const INLINE_CHUNKS = 1024;
const LIST_CHUNKS = 32_768;

export interface BackupProblem {
  path: string[];
  message: string;
}

export interface BackupResult {
  key: string;
  snapshot: Snapshot;
  /** For the signed receipt Cloud keeps: the hash of the snapshot object as stored. */
  ciphertextSha256: string;
  /** The stored version of the snapshot object, where storage keeps versions. */
  versionId: string | null;
  /** Files that could not be read, or changed while they were read. The backup still finishes. */
  problems: BackupProblem[];
  /** Files taken from the previous backup without being read again. */
  unchanged: number;
}

export interface BackupOptions {
  time?: Date;
  /** Bytes per pack. Tests make it small. */
  packTarget?: number;
  /** The snapshot's number, when a signed history kept elsewhere decides it. Otherwise one more than the newest stored. */
  sequence?: number;
  /**
   * The random part of the snapshot's name (16 to 64 hex characters), for a caller that must record the name
   * before the run starts. With `sequence` it fixes the whole name, so a run that stopped after storing its
   * snapshot can be recognised and is not made twice. Otherwise the name is random.
   */
  snapshotId?: string;
  /** Packs known to be damaged that storage has no note of. Their pieces are stored again. */
  knownDamaged?: Iterable<string>;
  /** What to compare with, when the caller needs the same one (see `Repository.newestSnapshot`). Otherwise the newest that opens. */
  parent?: { key: string; snapshot: Snapshot } | null;
  /** Stops the run, for a window that closes or a user who presses Stop. What was stored is kept for the next run. */
  signal?: AbortSignal;
  /** Called as the run goes: after every file, and after every chunk of a file being read. */
  onProgress?: (progress: { files: number; bytes: number; storedBytes: number }) => void;
  /**
   * Called at once for a pack the run found damaged and could not leave a note of in storage, for the caller to keep
   * in mind (`knownDamaged`). A run stopped later may have stored its pieces again, and then no later run finds it.
   */
  onUnnoted?: (pack: string) => void;
  /** Called for a file that could not be read when the new backup keeps it as the last one held it, all of it still stored. */
  onKept?: (path: string[], size: number) => void;
  /**
   * The run found damage in the last backup after it had already reused pieces of it, and goes through the source
   * again from the first top-level folder. Everything said about files so far no longer counts. Damage in what the last
   * backup lists of a top-level folder itself is found before that folder is listed, so a last folder without folders
   * of its own, made from what the run saw of the others, is listed once.
   */
  onRestart?: () => void;
}

/** The source could not give a file's content. */
class SourceError extends Error {}

async function* guarded(open: () => AsyncIterable<Uint8Array>) {
  try {
    // Opened in here, so a source that fails at once is treated like one that fails part-way.
    for await (const part of open()) {
      yield part;
    }
  } catch (error) {
    throw new SourceError(error instanceof Error ? error.message : String(error));
  }
}

const same = (before: Entry, now: SourceEntry) =>
  before.type === 'file' &&
  (before.key !== undefined && now.key !== undefined
    ? before.key === now.key
    : before.size === now.size && before.mtime === now.mtime);

/**
 * Backs up everything `source` offers as one new snapshot.
 * Order matters for safety: packs first, then the index, then the snapshot. A run that stops early
 * leaves packs nobody points at, which the next run adopts; it never leaves a snapshot pointing at
 * something missing.
 */
export async function backup(
  repository: Repository,
  source: Source,
  options: BackupOptions = {},
): Promise<BackupResult> {
  options.signal?.throwIfAborted();
  checkSnapshotId(options.snapshotId);
  await repository.loadIndex(options.knownDamaged);
  const data = new PackWriter(repository, options.packTarget);
  const trees = new PackWriter(repository, options.packTarget);
  const problems: BackupProblem[] = [];
  const stats = { files: 0, folders: 0, bytes: 0, storedBytes: 0 };
  let unchanged = 0;

  // A damaged newest backup must not stop the new one that makes up for it.
  const parent = options.parent === undefined ? await repository.newestSnapshot() : options.parent;

  const store = async (writer: PackWriter, plain: Buffer) => {
    const id = blobId(repository.keys, plain);
    await writer.add(id, plain);
    return id.toString('hex');
  };

  const report = (reading = 0) =>
    options.onProgress?.({ files: stats.files, bytes: stats.bytes + reading, storedBytes: data.storedBytes });

  const readFile = async (path: string[]) => {
    const ids: string[] = [];
    let bytes = 0;
    for await (const chunk of chunkStream(
      guarded(() => source.read(path)),
      repository.config.chunker,
      repository.gear,
    )) {
      options.signal?.throwIfAborted();
      ids.push(await store(data, chunk));
      bytes += chunk.length;
      report(bytes);
    }
    return { ids, bytes };
  };

  /**
   * A folder or chunk list of the last backup, or null when it can't be read. One that is damaged is noted, so this
   * backup stores it again: the same folder gives the same list, and would otherwise point at the damaged copy.
   */
  const readList = async (id: string): Promise<Buffer | null> => {
    try {
      return await repository.readBlob(id);
    } catch (error) {
      const damaged = await repository.assertDamage(error).then(
        () => true,
        () => false,
      );
      const pack = repository.index.get(id)?.pack;
      if (damaged && pack) {
        // Without the note a later run still reads the new copy: its index is the newer one (see `loadIndex`).
        await repository.recordDamagedPacks([pack]).catch(() => {
          repository.suspectPacks.add(pack);
          options.onUnnoted?.(pack);
        });
      }
      return null;
    }
  };

  /** Whether storage still holds all of a file of the last backup, none of it in a pack found damaged. */
  const held = async (before: Entry) => {
    if (before.type !== 'file' || !(before.chunks ?? []).every((id) => repository.holds(id))) {
      return false;
    }
    for (const list of before.lists ?? []) {
      // The list counts too: one that still opens, in a damaged pack, is stored again with the rest of the file.
      const ids = repository.holds(list) ? await readList(list) : null;
      if (!ids) {
        return false;
      }
      for (let at = 0; at < ids.length; at += 32) {
        if (!repository.holds(ids.toString('hex', at, at + 32))) {
          return false;
        }
      }
    }
    return true;
  };

  const file = async (path: string[], now: SourceEntry, before: Entry | undefined): Promise<Entry | null> => {
    const { size: _, ...rest } = now;
    // Reuse only what storage really holds, and not from a pack found damaged; anything else is read again.
    if (before && same(before, now) && (await held(before))) {
      unchanged++;
      return {
        ...rest,
        size: before.size,
        ...(before.lists ? { lists: before.lists } : { chunks: before.chunks ?? [] }),
      };
    }
    let read: Awaited<ReturnType<typeof readFile>>;
    try {
      read = await readFile(path);
      // A file that grew or shrank while it was read is read once more, then kept as read.
      if (read.bytes !== now.size) {
        read = await readFile(path);
        if (read.bytes !== now.size) {
          problems.push({ path, message: 'This file changed while it was being backed up' });
        }
      }
    } catch (error) {
      // Only a file that can't be read is skipped. A storage failure or a stop ends the run.
      if (!(error instanceof SourceError)) {
        throw error;
      }
      problems.push({ path, message: error.message });
      // It keeps what the last backup held of it, like an entry that can't be looked at.
      if (before && (await held(before))) {
        options.onKept?.(path, before.size);
        return before;
      }
      return null;
    }
    if (read.ids.length <= INLINE_CHUNKS) {
      return { ...rest, size: read.bytes, chunks: read.ids };
    }
    const lists: string[] = [];
    for (let at = 0; at < read.ids.length; at += LIST_CHUNKS) {
      lists.push(await store(trees, Buffer.from(read.ids.slice(at, at + LIST_CHUNKS).join(''), 'hex')));
    }
    return { ...rest, size: read.bytes, lists };
  };

  /** A folder's tree, with the files and bytes below it (a folder entry carries both, for browsing). */
  const totals = (tree: string, entries: Entry[]) => ({
    tree,
    files: entries.reduce((sum, entry) => sum + (entry.type === 'file' ? 1 : (entry.files ?? 0)), 0),
    bytes: entries.reduce((sum, entry) => sum + (entry.type === 'symlink' ? 0 : entry.size), 0),
  });

  const folder = async (
    path: string[],
    beforeTree: string | undefined,
  ): Promise<{ tree: string; files: number; bytes: number }> => {
    const before = new Map<string, Entry>();
    const listing = beforeTree ? await readList(beforeTree) : null;
    const earlierTree = listing && (JSON.parse(listing.toString()) as { entries: Entry[] }).entries;
    for (const entry of earlierTree ?? []) {
      before.set(entry.name, entry);
    }
    const entries: Entry[] = [];
    let listed: SourceEntry[] = [];
    try {
      listed = await source.list(path);
    } catch (error) {
      problems.push({ path, message: error instanceof Error ? error.message : String(error) });
      // A folder that can't be listed today keeps what it held in the last backup, instead of looking empty.
      if (earlierTree) {
        return totals(await store(trees, encodeTree(earlierTree)), earlierTree);
      }
    }
    let suspects = repository.suspectPacks.size;
    for (let at = 0; ; at++) {
      if (path.length === 0) {
        const tree = before.get(listed[at]?.name ?? '')?.tree;
        if (tree) {
          await readList(tree);
        }
        // Pieces reused before this damage was found may sit in the same pack. What is stored again by now is kept.
        if (repository.suspectPacks.size > suspects) {
          suspects = repository.suspectPacks.size;
          await data.flush();
          await trees.flush();
          entries.length = 0;
          problems.length = 0;
          Object.assign(stats, { files: 0, folders: 0, bytes: 0 });
          unchanged = 0;
          options.onRestart?.();
          at = -1;
          continue;
        }
      }
      const now = listed[at];
      if (!now) {
        break;
      }
      options.signal?.throwIfAborted();
      const child = [...path, now.name];
      if (!safeName(now.name)) {
        problems.push({ path: child, message: 'This name can’t be stored: it would not restore inside its folder' });
        continue;
      }
      const earlier = before.get(now.name);
      if (now.unreadable !== undefined) {
        // One entry that can't be looked at today keeps what it held in the last backup,
        // only when every blob it references is still held in the repository.
        problems.push({ path: child, message: now.unreadable });
        if (earlier) {
          if (earlier.type === 'symlink') {
            entries.push(earlier);
          } else if (earlier.type === 'file') {
            if (await held(earlier)) {
              entries.push(earlier);
              stats.files++;
              stats.bytes += earlier.size;
              options.onKept?.(child, earlier.size);
            }
          } else if (earlier.type === 'dir' && earlier.tree && repository.holds(earlier.tree)) {
            entries.push(earlier);
            stats.folders++;
            stats.files += earlier.files ?? 0;
            stats.bytes += earlier.size;
            options.onKept?.(child, earlier.size);
          }
        }
        continue;
      }
      if (now.type === 'dir') {
        const { size: _, ...rest } = now;
        const below = await folder(child, earlier?.type === 'dir' ? earlier.tree : undefined);
        entries.push({ ...rest, size: below.bytes, files: below.files, tree: below.tree });
        stats.folders++;
      } else if (now.type === 'symlink') {
        entries.push({ ...now, size: 0 });
      } else {
        const stored = await file(child, now, earlier);
        if (stored) {
          entries.push(stored);
          stats.files++;
          stats.bytes += stored.size;
          report();
        }
      }
    }
    return totals(await store(trees, encodeTree(entries)), entries);
  };

  let tree: string;
  try {
    tree = (await folder([], parent?.snapshot.tree)).tree;
    // A stop that arrives after the last file still stops: no snapshot is written.
    options.signal?.throwIfAborted();
  } catch (error) {
    // A stopped run keeps what it has: the next run adopts these packs and sends none of it again.
    if (options.signal?.aborted) {
      await data.flush();
    }
    throw error;
  }
  await data.flush();
  await trees.flush();
  await repository.writeIndex([...data.written, ...trees.written]);
  // A stop that arrives while the last packs and the index are written still stops: what is stored is
  // adopted by the next run, and no snapshot is written for a run that was told to stop.
  options.signal?.throwIfAborted();
  stats.storedBytes = data.storedBytes + trees.storedBytes;
  const written = await repository.writeSnapshot(
    {
      time: (options.time ?? new Date()).toISOString(),
      tree,
      parent: parent?.key ?? null,
      stats,
    },
    options.sequence,
    options.signal,
    options.snapshotId,
  );
  return { ...written, problems, unchanged };
}
