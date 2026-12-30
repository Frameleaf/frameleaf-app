import { type BackupResult, type Repository, type Snapshot, backup } from '@frameleaf/backup-core';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { CloudBackupAsset, CloudBackupIndexRepository } from 'src/repositories/cloud-backup-index.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetFileType } from 'src/enum.js';
import {
  CATALOG_PATH,
  CLOUD_BACKUP_CATALOG_VERSION,
  catalogFiles,
  databaseTreePath,
  fileTreePath,
  lockedKeyTreePath,
  treeKey,
} from 'src/utils/cloud-backup-catalog.js';
import {
  JXL_JPEG_RECON,
  cloudBackupJxlEnabled,
  jxlReconstruct,
  sha256OfFile as measure,
} from 'src/utils/cloud-backup-jxl.js';
import { BackupSource, type BackupSourceFile } from 'src/utils/cloud-backup-source.js';
import { VaultFileError, readVaultCatalog, readVaultFile } from 'src/utils/cloud-backup-vault.js';
import {
  CLOUD_BACKUP_MANIFEST_FORMAT,
  type CloudBackupAssetDetails,
  type CloudBackupAssetRecord,
  type CloudBackupManifest,
  type CloudBackupManifestFile,
  backupRecordFor,
  isSha256Hex,
  manifestFileTransform,
} from 'src/utils/cloud-backup.js';
import { compareCodeUnits } from 'src/utils/compare.js';
import {
  LOCKED_KEY_BACKUP_ROLE,
  lockedKeyBackupFiles,
  lockedKeyFileKeyId,
  lockedKeyGaps,
  lockedKeyOwners,
  pathsBeingReplaced,
  sealedFileOwnerKeyId,
  sealedOwnerKeyIdOrUnreadable,
  unreadableLockedKeyId,
} from 'src/utils/locked-backup.js';

/** Assets read from the library per query while the run's list of files is made. */
const ASSET_PAGE = 500;
/** Items whose record and details are read per query while the catalog is written. */
const DETAILS_PAGE = 1000;
/** Approximate chunk size flushed to disk while streaming the catalog JSON. */
const CATALOG_CHUNK_BYTES = 64 * 1024;

/** One file a run means to back up, as the library names it. */
type RunFile = {
  assetId: string | null;
  ownerId: string | null;
  role: string;
  path: string;
  tree: string;
  /** The checksum on record for it, trusted only when it was verified at this very path. */
  recorded: string | null;
};

type AssetRunFile = RunFile & { assetId: string };

/** FL-1033 / FL-2020: a JPEG original is offered to the engine as lossless JPEG XL when that is switched on. */
const mayRecompress = (file: RunFile, compactPhotos: boolean) =>
  compactPhotos && file.role === 'original' && /\.jpe?g$/i.test(file.path);

/** FL-2020: bytes saved by storing one file more compactly (`size - storedSize`, never negative). */
const fileBytesSaved = (file: Pick<CloudBackupManifestFile, 'size' | 'storedSize'>) =>
  file.storedSize !== undefined && file.storedSize < file.size ? file.size - file.storedSize : 0;

const assetFileSuffix = (file: AssetRunFile) => (file.role === 'original' ? 'original' : `${file.role}:${file.path}`);

const compareAssetFiles = (a: AssetRunFile, b: AssetRunFile): number => {
  const byAsset = compareCodeUnits(a.assetId, b.assetId);
  return byAsset !== 0 ? byAsset : compareCodeUnits(assetFileSuffix(a), assetFileSuffix(b));
};

/** What a finished backup holds, for this server's own records of it. Also read back from a stored catalog. */
export type CloudBackupRunSummary = {
  assets: number;
  files: number;
  bytes: number;
  /** FL-2020: bytes saved across files stored with a smaller transform (`sum(size - storedSize)`). */
  bytesSaved: number;
  /** Every item whose original is in the backup, with the hash of what was stored. */
  originals: Array<{ assetId: string; sha256: string }>;
  database: { key: string; sha256: string; size: number } | null;
};

export type CloudBackupRunOutcome = {
  stored: BackupResult;
  summary: CloudBackupRunSummary;
  /** Files read and sent now, and files taken from the previous backup without reading them. */
  uploaded: number;
  skipped: number;
  /** Files that could not be read and are in this backup as the last one holds them. */
  kept: number;
  /** Files that were gone or could not be read and are not in this backup, and files that changed while they were read. */
  missing: number;
  changed: number;
  /** Of the missing: all but the previews and copies this server makes (`REGENERATED`). Only an older backup may hold them. */
  unprotected: number;
  lockedKeyOwners: string[];
  lockedKeyIds: string[];
  sealedKeyIds: string[];
};

/** What this server makes from an original, and can make again: everything else is somebody's own work. */
const REGENERATED: ReadonlySet<string> = new Set([
  AssetFileType.FullSize,
  AssetFileType.Preview,
  AssetFileType.HdrPreview,
  AssetFileType.HdrFullSize,
  AssetFileType.Thumbnail,
  AssetFileType.EncodedVideo,
]);

/** Enough of an encrypted Locked file to read its header. */
const LOCKED_HEADER_MAX = 1024 * 1024;

/** A file as the last backup's catalog records it, and what is known of the item it belongs to. */
type EarlierFile = {
  file: CloudBackupManifestFile;
  checksum: Pick<CloudBackupAssetRecord, 'checksum' | 'checksumAlgorithm'>;
  /** Its item may be encrypted there: an original recorded with its checksum (FL-738), or without a record. */
  sealed: boolean;
};

const earlierKey = (role: string, subject: string | null, tree: string) => `${role}\0${subject ?? ''}\0${tree}`;

const recordEarlier = (catalog: CloudBackupManifest, into: Map<string, EarlierFile>) => {
  for (const [assetId, { checksum, checksumAlgorithm, files, ...asset }] of Object.entries(catalog.assets)) {
    const recorded = checksum ? { checksum, checksumAlgorithm } : {};
    for (const file of files) {
      into.set(earlierKey(file.role, assetId, file.objectKey!), {
        file,
        checksum: recorded,
        sealed: !!checksum || asset.fileCreatedAt === undefined,
      });
    }
  }
  for (const section of [catalog.profiles, catalog.lockedKeys ?? {}]) {
    for (const [ownerId, file] of Object.entries(section)) {
      into.set(earlierKey(file.role, ownerId, file.objectKey!), { file, checksum: {}, sealed: false });
    }
  }
};

/** What this server records of a backup, worked out from its catalog. */
export const summarizeCatalog = (catalog: CloudBackupManifest): CloudBackupRunSummary => {
  const files = catalogFiles(catalog);
  return {
    assets: Object.keys(catalog.assets).length,
    files: files.length,
    bytes: files.reduce((total, file) => total + file.size, 0),
    bytesSaved: files.reduce((total, file) => total + fileBytesSaved(file), 0),
    originals: Object.entries(catalog.assets).flatMap(([assetId, asset]) => {
      const original = asset.files.find((file) => file.role === 'original');
      return original ? [{ assetId, sha256: original.sha256 }] : [];
    }),
    database: catalog.database,
  };
};

/** Streams a gzipped file uncompressed in a single pass, forwarding read errors and closing on early stop. */
const openGunzipped = (path: string) => {
  const read = createReadStream(path, { highWaterMark: 1024 * 1024 });
  const gunzip = createGunzip();
  read.on('error', (error) => gunzip.destroy(error));
  gunzip.on('close', () => read.destroy());
  return read.pipe(gunzip);
};

/**
 * One cloud backup run on the backup engine (FL-1676): everything the run decided on, offered to the engine
 * as one tree, and the catalog of it written last (see `cloud-backup-catalog.ts`). The engine reads each
 * file once, cuts it into chunks, sends only the chunks storage does not hold, and takes a file that has
 * not changed since the previous backup from that backup without reading it.
 *
 * Nothing on this server is changed by a run except its own temporary files. Locked media is backed up
 * like any other (backend work reaches it), and nothing a run reads is shown to anybody.
 *
 * ponytail: a run that is stopped stores no snapshot, so the next one reads every file that is not in an
 * earlier backup again. Nothing is sent twice (the engine keeps what it stored), but a first backup of a
 * very large library that is paused every night reads from the start each time. The cure is a checkpoint
 * tree in the engine.
 */
export class CloudBackupRunner {
  constructor(
    private index: Pick<
      CloudBackupIndexRepository,
      'listAssets' | 'listProfileImages' | 'getAssetDetails' | 'getAlbumRecords' | 'getPersonRecords'
    >,
    private logger: LoggingRepository,
    private hashFile: (path: string) => Promise<string>,
  ) {}

  async run(options: {
    repository: Repository;
    runId: string;
    instanceId: string;
    createdAt: string;
    /** The backup's place in the signed history, and the id its name ends in: together they fix its name. */
    sequence: number;
    snapshotId: string;
    mediaLocation: string;
    /** Where the catalog is written before it is stored; emptied again when the run ends. */
    scratch: string;
    /** The dump made for this run (`.sql.gz`); stored uncompressed, so that daily dumps share most chunks. */
    dump: string;
    include: { thumbs: boolean; encodedVideo: boolean };
    /** FL-2020: store JPEG originals as lossless JPEG XL. Defaults to `cloudBackupJxlEnabled()` when omitted. */
    compactPhotos?: boolean;
    /** FL-362: the run's own decision, when it has one; otherwise everything `mayUpload` allows. */
    decisionRunId?: string;
    mayUpload: (ownerId: string | null) => boolean;
    signal: AbortSignal;
    /** Stops the run with this as its reason. */
    fail: (error: unknown) => void;
    onProgress?: (progress: { files: number; filesTotal: number; bytes: number; storedBytes: number }) => void;
  }): Promise<CloudBackupRunOutcome> {
    const { repository, signal } = options;
    const compactPhotos = options.compactPhotos ?? cloudBackupJxlEnabled();
    const outcome = {
      uploaded: 0,
      skipped: 0,
      kept: 0,
      missing: 0,
      changed: 0,
      unprotected: 0,
      lockedKeyOwners: [] as string[],
      lockedKeyIds: [] as string[],
      sealedKeyIds: [] as string[],
    };

    // FL-721: every Locked key file as it is (wrapped; no secret opens anything without it), read first:
    // turning encryption off deletes the key file once its files are plain, so a copy taken later could miss
    // the key this backup's ciphertext needs.
    const keys: RunFile[] = (await lockedKeyBackupFiles(options.mediaLocation))
      .filter(({ userId }) => options.mayUpload(userId))
      .map(({ userId, path }) => ({
        assetId: null,
        ownerId: userId,
        role: LOCKED_KEY_BACKUP_ROLE,
        path,
        tree: treeKey(lockedKeyTreePath(userId)),
        recorded: null,
      }));

    const lockedOwners = await lockedKeyOwners(options.mediaLocation);
    const { assetFiles, profileFiles, sorted } = await this.libraryFiles(options, outcome, lockedOwners);
    signal.throwIfAborted();

    const dumpName = basename(options.dump);
    const database: BackupSourceFile = {
      treePath: databaseTreePath(dumpName),
      path: options.dump,
      open: () => openGunzipped(options.dump),
      required: true,
    };
    const databaseKey = treeKey(database.treePath);
    const catalogPath = join(options.scratch, `catalog-${options.runId}.json`);
    await mkdir(options.scratch, { recursive: true, mode: 0o700 });

    let summary: CloudBackupRunSummary | undefined;
    let last: Snapshot | undefined;
    // files that could not be read and stay as the last backup holds them, with their size there
    const kept = new Map<string, number>();
    const filesTotal = keys.length + assetFiles.length + profileFiles.length + 2;
    const lockedKeySourceFiles = function* (): Generator<BackupSourceFile> {
      for (const { path, tree } of keys) {
        yield { treePath: tree.split('/'), path };
      }
    };
    // FL-1033 / FL-2020: JPEG originals as lossless JPEG XL, when switched on; anything else as it is
    const librarySourceFiles = function* (): Generator<BackupSourceFile> {
      for (const file of assetFiles) {
        const { path, tree } = file;
        yield mayRecompress(file, compactPhotos)
          ? { treePath: tree.split('/'), path, recompress: true }
          : { treePath: tree.split('/'), path };
      }
      for (const { path, tree } of profileFiles) {
        yield { treePath: tree.split('/'), path };
      }
    };
    const source: BackupSource = new BackupSource(
      [
        { name: 'locked-keys', files: lockedKeySourceFiles() },
        { name: 'database', files: [database] },
        { name: 'files', files: librarySourceFiles() },
        {
          name: 'catalog',
          files: async () => {
            summary = await this.writeCatalog(
              catalogPath,
              source,
              keys,
              assetFiles,
              profileFiles,
              sorted,
              databaseKey,
              kept,
              lockedOwners,
              options,
              outcome,
              last,
            );
            return [{ treePath: CATALOG_PATH, path: catalogPath, required: true }];
          },
        },
      ],
      options.fail,
      options.scratch,
    );

    try {
      // Chosen once, for the engine and for the catalog, which describes unread files as this backup's catalog does.
      const parent = await repository.newestSnapshot();
      last = parent?.snapshot;
      const stored = await backup(repository, source, {
        parent,
        onRestart: () => {
          source.restart();
          kept.clear();
        },
        sequence: options.sequence,
        snapshotId: options.snapshotId,
        time: new Date(options.createdAt),
        signal,
        onKept: (path, size) => kept.set(treeKey(path), size),
        onProgress: ({ files: done, bytes, storedBytes }) =>
          options.onProgress?.({ files: done, filesTotal, bytes, storedBytes }),
      });
      if (!summary) {
        throw new Error('The backup was stored without its catalog.');
      }
      const unreadable = stored.problems.filter(({ path }) => path[0] === 'files').length;
      if (unreadable > 0) {
        this.logger.warn(
          `Cloud backup run ${options.runId}: ${unreadable} file(s) could not be read or changed while they were read; the next run backs them up`,
        );
      }
      return { stored, summary, ...outcome };
    } finally {
      await rm(catalogPath, { force: true });
    }
  }

  /** Every file of every item the run keeps, and the profile pictures: what `files/` will hold. */
  private async libraryFiles(
    options: Parameters<CloudBackupRunner['run']>[0],
    outcome: { changed: number },
    lockedOwners: ReadonlySet<string>,
  ): Promise<{ assetFiles: AssetRunFile[]; profileFiles: RunFile[]; sorted: boolean }> {
    const assetFiles: AssetRunFile[] = [];
    const profileFiles: RunFile[] = [];
    let sorted = true;
    let afterId: string | null = null;
    while (true) {
      options.signal.throwIfAborted();
      const page: CloudBackupAsset[] = await this.index.listAssets({
        afterId,
        limit: ASSET_PAGE,
        includeThumbs: options.include.thumbs,
        includeEncodedVideo: options.include.encodedVideo,
        ...(options.decisionRunId && { decisionRunId: options.decisionRunId }),
      });
      if (page.length === 0) {
        break;
      }
      afterId = page.at(-1)!.id;
      // FL-362: an account the licence does not cover keeps its library here; none of it is uploaded
      const listed = page.filter((asset) => options.mayUpload(asset.ownerId)).flatMap((asset) => this.filesOf(asset));
      // FL-721: a file a seal, unseal or rewrap is replacing now (a `.fllk.tmp` sibling) is left for the
      // next run. Only people with a Locked key file can have one.
      const busy =
        lockedOwners.size > 0
          ? await pathsBeingReplaced(
              listed.filter(({ ownerId }) => ownerId && lockedOwners.has(ownerId)).map(({ path }) => path),
            )
          : new Set<string>();
      if (busy.size > 0) {
        this.logger.log(
          `Cloud backup run ${options.runId}: ${busy.size} Locked files are being encrypted now; the next run backs them up`,
        );
        outcome.changed += busy.size;
      }
      for (const file of listed) {
        if (busy.has(file.path)) {
          continue;
        }
        if (sorted && assetFiles.length > 0 && compareAssetFiles(assetFiles.at(-1)!, file) > 0) {
          sorted = false;
        }
        assetFiles.push(file);
      }
    }
    for (const { userId, path } of await this.index.listProfileImages()) {
      if (options.mayUpload(userId)) {
        profileFiles.push({
          assetId: null,
          ownerId: userId,
          role: 'profile',
          path,
          tree: treeKey(fileTreePath(path)),
          recorded: null,
        });
      }
    }
    return { assetFiles, profileFiles, sorted };
  }

  private filesOf(asset: CloudBackupAsset): AssetRunFile[] {
    const own: AssetRunFile[] = [
      {
        assetId: asset.id,
        ownerId: asset.ownerId,
        role: 'original',
        path: asset.originalPath,
        tree: treeKey(fileTreePath(asset.originalPath)),
        // trusted only when it was verified at this very path
        recorded:
          asset.sha256 && isSha256Hex(asset.sha256) && asset.checksumSize !== null && asset.checksumPathVerified
            ? asset.sha256
            : null,
      },
      ...asset.files.map((file) => ({
        assetId: asset.id,
        ownerId: asset.ownerId,
        role: file.type as string,
        path: file.path,
        tree: treeKey(fileTreePath(file.path)),
        recorded: null,
      })),
      // FL-1036: the owner's own edit history and unedited original, never REGENERATED.
      // ponytail: backed up only; restoring them (Cloud and Buddy Backup) is not built yet.
      ...(asset.companions ?? []).map((companion) => ({
        assetId: asset.id,
        ownerId: asset.ownerId,
        role: `companion-${companion.kind}`,
        path: companion.path,
        tree: treeKey(fileTreePath(companion.path)),
        recorded: null,
      })),
    ];
    if (own.length > 1) {
      own.sort(compareAssetFiles);
    }
    return own;
  }

  /**
   * The catalog, written to a file once the engine has been through everything else. For each file the
   * run listed it records what the snapshot holds: the hash of what the engine read, or, for a file the
   * engine took from the previous backup unread, the hash the previous catalog has for it. A file that was
   * gone, or that could not be read to its end, is left out and counted, unless the engine kept what the
   * previous backup holds of it, which is then described as that backup's catalog does (`keptCopy`). Memory
   * holds one page of item details at a time.
   */
  private async writeCatalog(
    path: string,
    source: BackupSource,
    keyFiles: RunFile[],
    assetFiles: AssetRunFile[],
    profileFiles: RunFile[],
    sorted: boolean,
    databaseKey: string,
    kept: ReadonlyMap<string, number>,
    lockedOwners: ReadonlySet<string>,
    options: Parameters<CloudBackupRunner['run']>[0],
    outcome: Omit<CloudBackupRunOutcome, 'stored' | 'summary'>,
    /** The backup the engine compared with. */
    last: Snapshot | undefined,
  ): Promise<CloudBackupRunSummary> {
    source.releaseTree();
    const { repository, signal } = options;
    const dump = source.hashed.get(databaseKey);
    if (!dump) {
      throw new Error('The database dump could not be read into the backup.');
    }
    const database = { key: databaseKey, sha256: dump.sha256, size: dump.size };

    // Read only when something was taken from the previous backup unread. The engine's index is loaded by now.
    let previous: Map<string, CloudBackupManifestFile> | undefined;
    /** Object keys whose previous catalog record indicates they may be sealed (e.g. restored under an older key). */
    const previousSealed = new Set<string>();
    /** What the last backup recorded for each file of each item or person, read only when the engine kept files. */
    const recorded = new Map<string, EarlierFile>();
    const earlier = async (tree: string) => {
      if (!previous) {
        previous = new Map();
        if (last) {
          const catalog = await readVaultCatalog(repository, last);
          for (const file of catalogFiles(catalog)) {
            previous.set(file.objectKey!, file);
          }
          for (const asset of Object.values(catalog.assets)) {
            const hasOriginal = asset.files.some((file) => file.role === 'original');
            if (asset.checksum || asset.fileCreatedAt === undefined || !hasOriginal) {
              for (const file of asset.files) {
                if (file.objectKey) {
                  previousSealed.add(file.objectKey);
                }
              }
            }
          }
          if (kept.size > 0) {
            recordEarlier(catalog, recorded);
          }
        }
      }
      return previous.get(tree);
    };

    const copy = join(options.scratch, `kept-${options.runId}`);
    /** The bytes the last backup holds of a file, up to `limit`, in `copy` for `use`. */
    const withStored = async <T>(tree: string, limit: number, use: () => Promise<T>): Promise<T> => {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of readVaultFile(repository, last!, tree, signal)) {
        parts.push(part);
        size += part.length;
        if (size >= limit) {
          break;
        }
      }
      await writeFile(copy, Buffer.concat(parts), { mode: 0o600 });
      try {
        return await use();
      } finally {
        await rm(copy, { force: true });
      }
    };

    /**
     * FL-1033: how the last backup holds a file it has no record of: as it is, or as a JPEG XL that turns back
     * into it. Null when it holds neither. ponytail: reads the stored file whole into memory; only for a file
     * the last catalog does not describe, which is rare.
     */
    const storedAs = async (
      tree: string,
      path: string,
      size: number,
    ): Promise<{
      read: { sha256: string; size: number };
      transform: ReturnType<typeof manifestFileTransform>;
    } | null> => {
      const disk = await measure(path);
      if (!last || disk.size !== size) {
        return null;
      }
      return withStored(tree, Number.MAX_SAFE_INTEGER, async () => {
        const stored = await measure(copy);
        if (stored.sha256 === disk.sha256 && stored.size === disk.size) {
          return { read: disk, transform: {} };
        }
        const back = `${copy}.jpg`;
        try {
          await jxlReconstruct(copy, back);
          const again = await measure(back);
          return again.sha256 === disk.sha256 && again.size === disk.size
            ? {
                read: disk,
                transform: { transform: JXL_JPEG_RECON, storedSha256: stored.sha256, storedSize: stored.size },
              }
            : null;
        } finally {
          await rm(back, { force: true });
        }
      });
    };

    /**
     * What the last backup holds of a file that could not be read, when this one still describes it truly: the
     * engine kept those bytes, they were recorded for this very item (or person) in this role, never only for
     * this path, which another item may have had, and the key file an encrypted one needs is in this backup too.
     */
    const keptCopy = async (file: RunFile): Promise<EarlierFile | null> => {
      const size = kept.get(file.tree);
      if (size === undefined) {
        return null;
      }
      await earlier(file.tree);
      const before = recorded.get(earlierKey(file.role, file.assetId ?? file.ownerId, file.tree));
      // FL-1033: of a file kept as JPEG XL the engine holds the JPEG XL's size, not the file's own
      if (!before || (before.file.storedSize ?? before.file.size) !== size) {
        return null;
      }
      try {
        if (file.role === LOCKED_KEY_BACKUP_ROLE) {
          const id = await withStored(file.tree, size, () => lockedKeyFileKeyId(copy, file.ownerId!));
          if (!id) {
            return null;
          }
          keptKeyIds.set(file.ownerId!, id);
        } else if (before.sealed) {
          const sealed = await withStored(file.tree, LOCKED_HEADER_MAX, () => sealedFileOwnerKeyId(copy));
          // one whose header cannot be read is opened by no key file; it is reported like one read now (FL-1500)
          const id = sealed === unreadableLockedKeyId(copy) ? unreadableLockedKeyId(file.path) : sealed;
          if (sealed && id === sealed && !capturedKeyIds.has(sealed)) {
            return null;
          }
          if (id && !sealedKeyIdSet.has(id)) {
            sealedKeyIdSet.add(id);
            outcome.sealedKeyIds.push(id);
          }
        }
      } catch (error) {
        if (error instanceof VaultFileError) {
          return null;
        }
        throw error;
      }
      return before;
    };
    const keptKeyIds = new Map<string, string>();
    const capturedKeyIds = new Set<string>();
    const sealedKeyIdSet = new Set<string>(outcome.sealedKeyIds);

    const leftOut = async (file: RunFile): Promise<CloudBackupManifestFile | null> => {
      const before = await keptCopy(file);
      if (!before) {
        outcome.missing++;
        if (!REGENERATED.has(file.role)) {
          outcome.unprotected++;
        }
        return null;
      }
      outcome.kept++;
      if (file.role === 'original' && file.assetId) {
        keptOriginals.set(file.assetId, before.checksum);
      }
      const { sha256, size, mtime } = before.file;
      return {
        role: file.role,
        path: file.path,
        objectKey: file.tree,
        sha256,
        size,
        mtime,
        ...manifestFileTransform(before.file),
      };
    };

    const stored = async (file: RunFile): Promise<CloudBackupManifestFile | null> => {
      const listed = source.listed.get(file.tree);
      if (!listed) {
        // gone when its folder was listed, or it could not be looked at
        return leftOut(file);
      }
      let read: { sha256: string; size: number };
      // FL-1033: set when storage holds the file's JPEG XL; `read` is the file's own hash and size either way
      let transform: ReturnType<typeof manifestFileTransform> = {};
      let sealed: string | null;
      if (source.opened.has(file.tree)) {
        const hashed = source.hashed.get(file.tree);
        if (!hashed) {
          return leftOut(file);
        }
        read = hashed;
        if (hashed.stored) {
          transform = {
            transform: JXL_JPEG_RECON,
            storedSha256: hashed.stored.sha256,
            storedSize: hashed.stored.size,
          };
        }
        // FL-738: encrypted or not as stored, whatever the file on disk is by now
        sealed =
          file.role !== LOCKED_KEY_BACKUP_ROLE && hashed.sealed ? await sealedOwnerKeyIdOrUnreadable(file.path) : null;
        outcome.uploaded++;
        // FL-721: an encrypted Locked file is copied as it is; its recorded checksum is the plaintext's, so
        // a difference is not a change.
        if (file.recorded && file.recorded !== read.sha256 && sealed === null) {
          outcome.changed++;
        }
      } else {
        // not read this run: the file is as the last backup stored it, so it is what the disk holds
        const before = await earlier(file.tree);
        const mayBeSealed =
          file.role !== LOCKED_KEY_BACKUP_ROLE &&
          (file.ownerId === null || lockedOwners.has(file.ownerId) || previousSealed.has(file.tree));
        sealed = mayBeSealed ? await sealedFileOwnerKeyId(file.path) : null;
        if (before?.size === listed.size) {
          read = before;
          transform = manifestFileTransform(before);
        } else if (before?.transform || mayRecompress(file, options.compactPhotos ?? cloudBackupJxlEnabled())) {
          // FL-1033: storage may hold this file as JPEG XL, and the last catalog does not say (a run that left
          // it out, say). Hashing the file on disk would describe bytes storage may not hold, so what storage
          // holds is read and compared instead; a file it does not truly hold is reported as not backed up.
          const found = await storedAs(file.tree, file.path, listed.size).catch(() => null);
          if (!found) {
            return leftOut(file);
          }
          ({ read, transform } = found);
        } else {
          read = { sha256: await this.hashFile(file.path), size: listed.size };
        }
        outcome.skipped++;
      }
      if (sealed && !sealedKeyIdSet.has(sealed)) {
        sealedKeyIdSet.add(sealed);
        outcome.sealedKeyIds.push(sealed);
      }
      if (sealed !== null && file.role === 'original' && file.assetId) {
        sealedOriginals.add(file.assetId);
      }
      return {
        role: file.role,
        path: file.path,
        objectKey: file.tree,
        sha256: read.sha256,
        size: read.size,
        mtime: new Date(listed.mtime).toISOString(),
        ...transform,
      };
    };
    const sealedOriginals = new Set<string>();
    /** FL-738: an original kept from the last backup keeps the checksum recorded for it there, or none. */
    const keptOriginals = new Map<string, Pick<CloudBackupAssetRecord, 'checksum' | 'checksumAlgorithm'>>();

    const summary: CloudBackupRunSummary = { assets: 0, files: 0, bytes: 0, bytesSaved: 0, originals: [], database };
    const count = (file: CloudBackupManifestFile) => {
      summary.files++;
      summary.bytes += file.size;
      summary.bytesSaved += fileBytesSaved(file);
    };
    const lockedKeys: string[] = [];
    // the key files first: an encrypted file kept from the last backup needs its key file in this one
    for (const file of keyFiles) {
      if (!file.ownerId) {
        continue;
      }
      const entry = await stored(file);
      if (!entry) {
        continue;
      }
      count(entry);
      lockedKeys.push(`${JSON.stringify(file.ownerId)}:${JSON.stringify(entry)}`);
      outcome.lockedKeyOwners.push(file.ownerId);
      const id = keptKeyIds.get(file.ownerId) ?? (await lockedKeyFileKeyId(file.path, file.ownerId));
      if (id) {
        outcome.lockedKeyIds.push(id);
        capturedKeyIds.add(id);
      }
    }
    const albumIds = new Set<string>();
    const people = new Map<string, { ownerId: string; personId: string }>();
    if (!sorted) {
      assetFiles.sort(compareAssetFiles);
    }
    const index = this.index;

    async function* chunks(): AsyncGenerator<string> {
      let buffer = '';
      const append = (part: string): string | null => {
        buffer += part;
        if (buffer.length < CATALOG_CHUNK_BYTES) {
          return null;
        }
        const out = buffer;
        buffer = '';
        return out;
      };
      const header = {
        format: CLOUD_BACKUP_MANIFEST_FORMAT,
        version: CLOUD_BACKUP_CATALOG_VERSION,
        instanceId: options.instanceId,
        createdAt: options.createdAt,
        database,
      };
      buffer = `${JSON.stringify(header).slice(0, -1)},"assets":{`;

      for (let at = 0; at < assetFiles.length;) {
        signal.throwIfAborted();
        // A page of whole items: one item's files are never split across two pages.
        let end = at;
        const pageFiles = new Map<string, AssetRunFile[]>();
        while (end < assetFiles.length && (pageFiles.size < DETAILS_PAGE || pageFiles.has(assetFiles[end].assetId))) {
          const item = assetFiles[end];
          const group = pageFiles.get(item.assetId);
          if (group) {
            group.push(item);
          } else {
            pageFiles.set(item.assetId, [item]);
          }
          end++;
        }
        const details = await index.getAssetDetails(pageFiles.keys().toArray());
        for (const [assetId, own] of pageFiles) {
          const kept: CloudBackupManifestFile[] = [];
          for (const file of own) {
            const entry = await stored(file);
            if (entry) {
              kept.push(entry);
              count(entry);
            }
          }
          if (kept.length === 0) {
            continue;
          }
          const original = kept.find((file) => file.role === 'original');
          if (original) {
            summary.originals.push({ assetId, sha256: original.sha256 });
          }
          const known: { record: CloudBackupAssetRecord; details: CloudBackupAssetDetails } | undefined =
            details.get(assetId);
          if (known) {
            for (const album of known.details.albums) {
              albumIds.add(album.id);
            }
            for (const face of known.details.faces) {
              if (face.personId && own[0].ownerId) {
                people.set(`${own[0].ownerId}:${face.personId}`, { ownerId: own[0].ownerId, personId: face.personId });
              }
            }
          }
          const body = JSON.stringify({
            owner: own[0].ownerId,
            files: kept,
            ...(known && {
              // FL-738: the item's checksum is kept only for an original that is encrypted in this backup
              ...backupRecordFor(known.record, !!original && sealedOriginals.has(assetId)),
              ...keptOriginals.get(assetId),
              details: known.details,
            }),
          });
          const flushed = append(`${summary.assets > 0 ? ',' : ''}${JSON.stringify(assetId)}:${body}`);
          summary.assets++;
          if (flushed !== null) {
            yield flushed;
          }
        }
        at = end;
      }

      const afterAssets = append('},"profiles":{');
      if (afterAssets !== null) {
        yield afterAssets;
      }
      let profileCount = 0;
      for (const file of profileFiles) {
        const entry = await stored(file);
        if (!entry || !file.ownerId) {
          continue;
        }
        count(entry);
        const flushed = append(
          `${profileCount > 0 ? ',' : ''}${JSON.stringify(file.ownerId)}:${JSON.stringify(entry)}`,
        );
        profileCount++;
        if (flushed !== null) {
          yield flushed;
        }
      }

      const afterProfiles = append('}');
      if (afterProfiles !== null) {
        yield afterProfiles;
      }
      // FL-721: only when someone has a key file
      if (lockedKeys.length > 0) {
        let lockedFlushed = append(',"lockedKeys":{');
        if (lockedFlushed !== null) {
          yield lockedFlushed;
        }
        for (let i = 0; i < lockedKeys.length; i++) {
          lockedFlushed = append(`${i > 0 ? ',' : ''}${lockedKeys[i]}`);
          if (lockedFlushed !== null) {
            yield lockedFlushed;
          }
        }
        lockedFlushed = append('}');
        if (lockedFlushed !== null) {
          yield lockedFlushed;
        }
      }

      const albums = await index.getAlbumRecords([...albumIds]);
      let albumsFlushed = append(',"albums":{');
      if (albumsFlushed !== null) {
        yield albumsFlushed;
      }
      let albumCount = 0;
      for (const [albumId, album] of albums) {
        albumsFlushed = append(`${albumCount > 0 ? ',' : ''}${JSON.stringify(albumId)}:${JSON.stringify(album)}`);
        albumCount++;
        if (albumsFlushed !== null) {
          yield albumsFlushed;
        }
      }

      const persons = await index.getPersonRecords(people.values().toArray());
      let peopleFlushed = append('},"people":{');
      if (peopleFlushed !== null) {
        yield peopleFlushed;
      }
      let personCount = 0;
      for (const [personKey, person] of persons) {
        peopleFlushed = append(`${personCount > 0 ? ',' : ''}${JSON.stringify(personKey)}:${JSON.stringify(person)}`);
        personCount++;
        if (peopleFlushed !== null) {
          yield peopleFlushed;
        }
      }

      yield `${buffer}}}`;
    }

    await pipeline(Readable.from(chunks()), createWriteStream(path, { mode: 0o600 }), { signal });

    // FL-721: encrypted files whose owner had no key file when the run started (encryption turned on, or
    // off and on, during the run) would make a backup no secret can open. Never hidden: the run fails
    // before its snapshot, and the earlier backups, with their key files, stay as they are. The owner is
    // the file's first recipient, so a partner copy needs the owner's key file, never the partner's.
    // A key id that matches no live key file is an item restored under an older key (spec §9): reported,
    // never a failure, since no backup could ever capture its key file.
    const { keyless, older, unreadable } = await lockedKeyGaps(
      outcome.sealedKeyIds,
      new Set(outcome.lockedKeyIds),
      options.mediaLocation,
    );
    if (unreadable.length > 0) {
      this.logger.warn(
        `Cloud backup run ${options.runId}: ${unreadable.length} file(s) start like an encrypted Locked file but cannot be read as one; backed up as they are: ${unreadable.slice(0, 5).join(', ')}`,
      );
    }
    if (older.length > 0) {
      this.logger.warn(
        `Cloud backup run ${options.runId}: encrypted Locked files under ${older.length} older key(s) that no key file opens; they are backed up as they are`,
      );
    }
    if (keyless.length > 0) {
      this.logger.warn(
        `Cloud backup run ${options.runId}: encrypted Locked files of ${keyless.length} person(s) had no key file when the run started`,
      );
      throw new Error(
        `This backup found encrypted Locked files for ${keyless.length} person(s) whose key file was not there when it started. Their encryption changed during the backup; the next backup includes it.`,
      );
    }
    return summary;
  }
}

/** SHA-256 of a file on disk, for the rare file the engine reused whose hash no earlier catalog holds. */
export const sha256OfFile = async (path: string) => {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) {
    hash.update(part as Buffer);
  }
  return hash.digest('hex');
};
