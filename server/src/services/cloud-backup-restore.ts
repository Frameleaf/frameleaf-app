import { isLockedFile } from '@frameleaf/locked-crypto';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { CryptoRepository } from 'src/repositories/crypto.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { StorageRepository } from 'src/repositories/storage.repository.js';
import type { RestoreDetailsMode } from 'src/utils/cloud-backup-details.js';
import { StorageFolder } from 'src/enum.js';
import { CloudBackupCheckpoint } from 'src/services/cloud-backup-maintenance.js';
import { flushBuddyDirectory } from 'src/utils/buddy-backup-vault.js';
import { asHumanReadable } from 'src/utils/bytes.js';
import {
  assertOwnerRestoreFile,
  assertOwnerRestorePublished,
  captureOwnerRestoreFile,
} from 'src/utils/cloud-backup-owner-path.js';
import { VaultFileError } from 'src/utils/cloud-backup-vault.js';
import { CloudBackupManifest, manifestFileObjectKey } from 'src/utils/cloud-backup.js';
import { compareCodeUnits } from 'src/utils/compare.js';
import { isValidDatabaseBackupName } from 'src/utils/database-backups.js';
import { getDiskUsage } from 'src/utils/disk-usage.js';
import {
  LOCKED_KEY_BACKUP_ROLE,
  isEncryptedWithOlderKey,
  liveLockedKeyIds,
  lockedKeyFilePath,
} from 'src/utils/locked-backup.js';
import { retainFile } from 'src/utils/media-health-roots.js';

/**
 * What a restore brings back (FL-164, CLD-302):
 * - `files`: the chosen assets' files (every asset when none is chosen, with the profile images) into
 *   `<media>/frameleaf/restore/<operation>`, where Library Care's search for missing originals finds them.
 *   Nothing in the library is touched.
 * - `asset`: one asset's files back where the library expects them. A file already there that is not the
 *   backed-up one is moved to `<media>/frameleaf/restore/replaced/<operation>` first, never deleted. A
 *   deleted asset is made again from its manifest record, and one still in the library gets its details
 *   back as the snapshot's `details` says (manifest v2).
 * - `album`: the album's members as `asset` does for one, then the album itself made again, or its lost
 *   members added back (manifest v2).
 * - `database`: the manifest's database dump into `<media>/backups`, where the maintenance restore lists it.
 * - `library`: every file back in its place, as `asset` does for one, and the database dump as `database`.
 *   FL-721: also each person's Locked key file, with mode 0600, and only in this scope. A live key file is
 *   never replaced: the backed-up one is kept in `<media>/frameleaf/restore/replaced/<operation>/locked-keys`
 *   for the recovery CLI, and items the live key does not open are counted (`encryptedWithOlderKey`). Only
 *   with no live key file does the backed-up one go to `<media>/locked-keys/<userId>.json`.
 */
export type CloudBackupRestoreScope = 'files' | 'asset' | 'album' | 'database' | 'library';

/** Called for a no-op read preflight, then for publication; each guard releases before whole-file I/O. */
export type OwnerRestorePublisher = (
  file: CloudBackupRestoreFile,
  staged: string,
  publish: () => Promise<'written' | 'skipped' | 'replaced'>,
  phase?: 'inspect' | 'publish',
) => Promise<'written' | 'skipped' | 'replaced'>;
export type BackupObjectReader = (
  key: string,
  destination: string,
  sha256: string,
) => Promise<{ size: number; sha256: string }>;

export type CloudBackupRestoreSnapshot = {
  version: 1;
  /** Absent on admin operations. Credentials are never persisted. */
  owner?: {
    ownerId: string;
    sessionId: string;
    assetHashes: Record<string, string>;
    current: Record<
      string,
      { ownerId: string; originalPath: string; checksum: string; checksumAlgorithm: string; isExternal: boolean }
    >;
  };
  bucketRef: string;
  keyFingerprint: string;
  manifestKey: string;
  scope: CloudBackupRestoreScope;
  assetIds: string[] | null;
  /** `album`: the album the members in `assetIds` belong to. */
  albumId?: string | null;
  /** `asset` and `album`: how the details of items still in the library come back; `keep` when absent. */
  details?: RestoreDetailsMode;
  /** FL-1677, `files`: files and folders by their storage paths when backed up, instead of items. */
  paths?: string[];
  /** FL-1677: with `paths`, the folder they go under; where they were when null. */
  folder?: string | null;
};

/** Where a restore has got to, kept on the operation row as its result. */
export type CloudBackupRestoreResult = {
  task: 'restore';
  /** `library`: the files are back; items, details and the album are being put back. */
  phase: 'files' | 'library' | 'database' | 'done';
  /** The last file written, in the plan's order: a resumed restore carries on after it. */
  cursor: string | null;
  files: number;
  filesTotal: number;
  bytes: number;
  bytesTotal: number;
  /** Files already in place with the backed-up content. */
  skipped: number;
  /** Files that were in the way and moved aside. */
  replaced: number;
  /** The folder a `files` restore writes to. */
  destination: string | null;
  /** The dump's name in `<media>/backups`, once it is there. */
  databaseFile: string | null;
  /** Assets whose files went back in place: their thumbnails and previews are made again. */
  restoredAssetIds: string[];
  /** Deleted items made again from their manifest record. */
  recreated: number;
  /** Items still in the library whose details came back. */
  detailsRestored: number;
  /** FL-721: restored encrypted items that this server's Locked key file for their owner does not open. */
  encryptedWithOlderKey: number;
  /** FL-721: backed-up key files kept in the replaced folder because a live key file was there. */
  lockedKeysKept: number;
  /**
   * FL-1333: the file an owner restore is publishing, saved before it publishes and dropped once the file is
   * counted, with how that publication counts. A resumed restore that finds exactly the backed-up bytes at that
   * file's target counts it this way rather than as skipped, so its item still gets new thumbnails.
   */
  publishing?: { fileKey: string; outcome: 'written' | 'replaced' };
};

/** What a restore records once a file is counted: no publication is under way. */
const withoutPublishing = ({
  publishing: _publishing,
  ...result
}: CloudBackupRestoreResult): CloudBackupRestoreResult => result;

/** A checkpoint before an owner publication asked the restore to stop (pause or cancel): nothing was published. */
class RestoreStopped extends Error {}

/** One file a restore writes, verified against `sha256` before it lands at `target`. */
export type CloudBackupRestoreFile = {
  fileKey: string;
  assetId: string | null;
  /** The manifest's role for the file: `original`, `sidecar`, a thumbnail, `profile` or `locked-key`. */
  role: string;
  sha256: string;
  objectKey?: string;
  size: number;
  target: string;
  inPlace: boolean;
};

/** Scopes that put files back where the library expects them rather than into a restore folder. */
export const IN_PLACE_SCOPES: ReadonlySet<CloudBackupRestoreScope> = new Set(['asset', 'album', 'library']);

export const RESTORE_FOLDER = join('frameleaf', 'restore');
export const RESTORE_REPLACED_FOLDER = join('frameleaf', 'restore', 'replaced');
/** Files written between two checkpoints. */
const RESTORE_BATCH = 25;
/** FL-2029: room a restore leaves free, as Buddy's restore does. */
const RESTORE_HEADROOM = 1024 ** 3;
/** Assets a restore lists for thumbnails to be made again; the rest are made by the nightly jobs. */
const RESTORED_ASSETS_KEPT = 5000;

export const emptyRestoreResult = (): CloudBackupRestoreResult => ({
  task: 'restore',
  phase: 'files',
  cursor: null,
  files: 0,
  filesTotal: 0,
  bytes: 0,
  bytesTotal: 0,
  skipped: 0,
  replaced: 0,
  destination: null,
  databaseFile: null,
  restoredAssetIds: [],
  recreated: 0,
  detailsRestored: 0,
  encryptedWithOlderKey: 0,
  lockedKeysKept: 0,
});

/** FL-2029: the drive has no room for this restore. Its message names sizes only, never a path. */
export class RestoreSpaceError extends Error {}

/** Whether `path` is inside `folder`, after resolving `..` and the like. */
const isInside = (folder: string, path: string) => {
  const root = resolve(folder);
  const target = resolve(path);
  return target.startsWith(`${root}${sep}`);
};

/** A file name that cannot climb out of the folder it is written to. */
const safeName = (path: string, fallback: string) => {
  const name = basename(path).replaceAll(/[\0/\\]/g, '_');
  return name && name !== '.' && name !== '..' ? name : fallback;
};

/** The name a restored dump gets in `<media>/backups`: listed by the maintenance restore, never pruned by it. */
export const restoredDumpName = (key: string) => {
  const name = `cloud-restore-${safeName(key, 'database.sql.gz').replace(/^cloud-backup-/, '')}`;
  if (!isValidDatabaseBackupName(name)) {
    throw new Error('The backup names a database dump this server cannot restore.');
  }
  return name;
};

/**
 * A name next to `path` for an asset whose old path another asset holds now (a storage template reuses a
 * freed path). The same asset always gets the same name, so a resumed restore plans the same target.
 * ponytail: a second collision on this name is not checked; the occupant would be moved aside as usual.
 */
const besidePath = (path: string, assetId: string) => {
  const ext = extname(path);
  return `${path.slice(0, path.length - ext.length)}+${safeName(assetId, 'asset').slice(0, 8)}${ext}`;
};

/**
 * The files a restore writes, in a fixed order (`fileKey`), from the manifest and the scope. In-place
 * targets outside the media folder (a manifest from another layout) go to the restore folder instead;
 * an asset's original goes back to where the library expects it now, which a storage template may have
 * changed since the backup. Only assets the manifest holds are restored.
 */
export const restorePlan = (options: {
  manifest: CloudBackupManifest;
  scope: CloudBackupRestoreScope;
  assetIds: string[] | null;
  operationId: string;
  mediaLocation: string;
  currentOriginals: ReadonlyMap<string, string>;
  /** Per asset made again from this backup, its backed-up paths another asset holds now. */
  takenPaths?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * FL-1677, files scope: the files and folders to restore, by their storage paths when backed up. Each goes
   * back where it was (inside the media folder; else to the restore folder), or under `folder` keeping the
   * shape below the chosen folder's parent.
   */
  paths?: string[] | null;
  folder?: string | null;
}): { files: CloudBackupRestoreFile[]; destination: string | null } => {
  const { manifest, scope, operationId, mediaLocation } = options;
  const paths = options.paths?.map((path) => resolve(path)) ?? null;
  const chosenPath = (path: string) =>
    paths?.find((chosen) => resolve(path) === chosen || isInside(chosen, path)) ?? null;
  if (scope === 'database') {
    return { files: [], destination: null };
  }
  const restoreRoot = join(mediaLocation, RESTORE_FOLDER, operationId);
  const inPlace = IN_PLACE_SCOPES.has(scope);
  const chosen = options.assetIds ? new Set(options.assetIds) : null;
  const files: CloudBackupRestoreFile[] = [];

  for (const [assetId, asset] of Object.entries(manifest.assets)) {
    if (chosen && !chosen.has(assetId)) {
      continue;
    }
    for (const [index, file] of asset.files.entries()) {
      const fileKey = `${assetId}:${String(index).padStart(3, '0')}`;
      const name = `${safeName(file.role, 'file')}-${safeName(file.path, file.sha256)}`;
      const inFolder = join(restoreRoot, safeName(assetId, 'asset'), name);
      let target = inFolder;
      if (paths) {
        const root = chosenPath(file.path);
        if (!root) {
          continue;
        }
        if (options.folder) {
          target = join(options.folder, relative(dirname(root), resolve(file.path)));
        } else if (isInside(mediaLocation, file.path)) {
          target = file.path;
        }
        files.push({
          fileKey,
          assetId,
          role: file.role,
          sha256: file.sha256,
          ...(file.objectKey && { objectKey: file.objectKey }),
          size: file.size,
          target,
          inPlace: !options.folder && target !== inFolder,
        });
        continue;
      }
      if (inPlace) {
        const current = file.role === 'original' ? options.currentOriginals.get(assetId) : undefined;
        const wanted =
          current ?? (options.takenPaths?.get(assetId)?.has(file.path) ? besidePath(file.path, assetId) : file.path);
        target = isInside(mediaLocation, wanted) ? wanted : inFolder;
      }
      files.push({
        fileKey,
        assetId,
        role: file.role,
        sha256: file.sha256,
        ...(file.objectKey && { objectKey: file.objectKey }),
        size: file.size,
        target,
        inPlace: inPlace && target !== inFolder,
      });
    }
  }
  if (!chosen && !paths) {
    for (const [userId, file] of Object.entries(manifest.profiles)) {
      const inFolder = join(restoreRoot, 'profiles', `${safeName(userId, 'user')}-${safeName(file.path, file.sha256)}`);
      const target = inPlace && isInside(mediaLocation, file.path) ? file.path : inFolder;
      files.push({
        fileKey: `~profile:${userId}`,
        assetId: null,
        role: 'profile',
        sha256: file.sha256,
        ...(file.objectKey && { objectKey: file.objectKey }),
        size: file.size,
        target,
        inPlace: target !== inFolder,
      });
    }
  }
  if (!chosen && scope === 'library') {
    for (const [userId, file] of Object.entries(manifest.lockedKeys ?? {})) {
      // where this server keeps the key file, whatever path the backed-up server had
      const target = lockedKeyFilePath(mediaLocation, userId);
      if (!target) {
        continue;
      }
      files.push({
        fileKey: `~locked-key:${userId}`,
        assetId: null,
        role: LOCKED_KEY_BACKUP_ROLE,
        sha256: file.sha256,
        ...(file.objectKey && { objectKey: file.objectKey }),
        size: file.size,
        target,
        inPlace: true,
      });
    }
  }
  return {
    files: files.toSorted((a, b) => compareCodeUnits(a.fileKey, b.fileKey)),
    // chosen paths put back in place report no folder, unless one of them had to go to the restore folder
    destination: inPlace
      ? null
      : (options.folder ?? (paths && files.every((file) => file.inPlace) ? null : restoreRoot)),
  };
};

/**
 * Restores from a backup's catalog (FL-164). Every file is read through `read` (Cloud Backup reads it out
 * of the backup engine's snapshot, Buddy Backup from its vault), written to a partial file and moved into
 * place only when it hashes to what the catalog says; a missing or mismatched file stops the restore, names
 * it, and leaves everything already restored as it is. A file that is already in place with the backed-up
 * content is left alone. Used by the `cloud_restore` worker and by the `frameleaf-admin cloud-backup restore`
 * command, which has no web app to report to.
 */
export class CloudBackupRestorer {
  constructor(
    private storage: StorageRepository,
    private crypto: CryptoRepository,
    private logger: LoggingRepository,
  ) {}

  /**
   * FL-2029: refuses before writing anything when the files that will be written below the media folder (plus
   * the database dump) would not fit with 1 GiB to spare, so a restore cannot fill the drive partway. A file
   * already at its target with the backed-up size counts as in place; a missing one, or a different one that is
   * moved aside (its bytes stay on the drive), needs its full size. The targets are only looked at when the whole
   * restore might not fit, so a restore with room to spare costs one free-space read.
   * ponytail: measures the media folder's volume only. A file going outside it (an external library, or files
   * restored to a chosen folder) is not counted, and a drive mounted below the media folder (thumbnails) is
   * counted against it. Measure per volume if that matters. If free space cannot be read the restore goes ahead.
   */
  private async requireFreeSpace(
    pending: CloudBackupRestoreFile[],
    database: { key: string; size: number } | null | undefined,
    options: { mediaLocation: string; backupsFolder: string },
  ) {
    const { mediaLocation } = options;
    const written = pending
      .filter((file) => isInside(mediaLocation, file.target))
      .map(({ target, size }) => ({ target, size }));
    if (database) {
      const target = join(options.backupsFolder, restoredDumpName(database.key));
      if (isInside(mediaLocation, target)) written.push({ target, size: database.size });
    }
    const most = written.reduce((sum, file) => sum + file.size, 0);
    if (most === 0) return;
    let available: number;
    try {
      ({ available } = await getDiskUsage(mediaLocation));
    } catch (error) {
      this.logger.warn(`Restore free space not checked: ${error}`);
      return;
    }
    if (most + RESTORE_HEADROOM <= available) return;
    let needed = 0;
    for (const file of written) {
      let size: number | null = null;
      try {
        ({ size } = await this.storage.stat(file.target));
      } catch {
        // missing: written in full
      }
      if (size !== file.size) needed += file.size;
    }
    if (needed + RESTORE_HEADROOM > available) {
      throw new RestoreSpaceError(
        `More free space is needed for this restore: it needs ${asHumanReadable(needed + RESTORE_HEADROOM)} and ${asHumanReadable(available)} is free.`,
      );
    }
  }

  async restore(options: {
    /** Brings one backed-up file, named by its catalog key, to a path that does not exist yet. */
    read: BackupObjectReader;
    /** Stage on the target volume so external-library publication remains an atomic rename. */
    stageBesideTarget?: boolean;
    manifest: CloudBackupManifest;
    scope: CloudBackupRestoreScope;
    files: CloudBackupRestoreFile[];
    destination: string | null;
    mediaLocation: string;
    backupsFolder: string;
    operationId: string;
    start: CloudBackupRestoreResult;
    checkpoint: CloudBackupCheckpoint<CloudBackupRestoreResult>;
    /** After the files: puts items, details and albums back (`asset` and `album`). Safe to run again. */
    library?: (result: CloudBackupRestoreResult) => Promise<CloudBackupRestoreResult>;
    /** Owner-only mode: stage and verify before invoking a current authorization/target guard. */
    publish?: OwnerRestorePublisher;
    /** Persist verified file evidence before advancing a destination-specific cursor. */
    completedFile?: (file: CloudBackupRestoreFile, outcome: 'written' | 'skipped' | 'replaced') => Promise<void>;
  }): Promise<CloudBackupRestoreResult | null> {
    const { manifest, scope, files, checkpoint } = options;
    const database = scope === 'database' || scope === 'library' ? manifest.database : null;
    if ((scope === 'database' || scope === 'library') && !database) {
      throw new Error('This backup has no database dump to restore.');
    }
    let result: CloudBackupRestoreResult = {
      ...options.start,
      destination: options.destination,
      filesTotal: files.length + (database ? 1 : 0),
      bytesTotal: files.reduce((total, file) => total + file.size, 0) + (database?.size ?? 0),
    };

    if (result.phase === 'files') {
      const { cursor } = result;
      const pending = cursor ? files.filter((file) => compareCodeUnits(file.fileKey, cursor) > 0) : files;
      await this.requireFreeSpace(pending, database, options);
      for (let at = 0; at < pending.length; at += RESTORE_BATCH) {
        for (const planned of pending.slice(at, at + RESTORE_BATCH)) {
          const file = await this.keyFileTarget(planned, options);
          const earlier = result.publishing?.fileKey === file.fileKey ? result.publishing.outcome : undefined;
          let outcome: 'written' | 'skipped' | 'replaced';
          try {
            outcome = await this.restoreFile(manifestFileObjectKey(file), file, {
              ...options,
              publishedEarlier: earlier,
              // FL-1333: saved before an owner publication, so a resume knows this restore put the file there
              beforePublish: async (counts) => {
                result = { ...withoutPublishing(result), publishing: { fileKey: file.fileKey, outcome: counts } };
                if (!(await checkpoint(result))) throw new RestoreStopped();
              },
            });
          } catch (error) {
            if (error instanceof RestoreStopped) return null;
            throw error;
          }
          await options.completedFile?.(file, outcome);
          result = {
            ...withoutPublishing(result),
            lockedKeysKept: result.lockedKeysKept + (file === planned ? 0 : 1),
            cursor: file.fileKey,
            files: result.files + 1,
            bytes: result.bytes + file.size,
            skipped: result.skipped + (outcome === 'skipped' ? 1 : 0),
            replaced: result.replaced + (outcome === 'replaced' ? 1 : 0),
            restoredAssetIds:
              file.inPlace &&
              file.assetId &&
              outcome !== 'skipped' &&
              !result.restoredAssetIds.includes(file.assetId) &&
              result.restoredAssetIds.length < RESTORED_ASSETS_KEPT
                ? [...result.restoredAssetIds, file.assetId]
                : result.restoredAssetIds,
          };
          if (options.publish && !(await checkpoint(result))) return null;
        }
        if (!options.publish && !(await checkpoint(result))) {
          return null;
        }
      }
      result = { ...result, phase: 'library' };
      if (!(await checkpoint(result))) {
        return null;
      }
    }

    if (result.phase === 'library') {
      if (options.library) {
        result = await options.library(result);
      }
      result = { ...result, phase: database ? 'database' : 'done' };
    }

    if (result.phase === 'database' && database) {
      const name = restoredDumpName(database.key);
      const target = join(options.backupsFolder, name);
      const outcome = await this.restoreFile(
        database.key,
        {
          fileKey: '~database',
          assetId: null,
          role: 'database',
          sha256: database.sha256,
          size: database.size,
          target,
          inPlace: true,
        },
        options,
      );
      result = {
        ...result,
        phase: 'done',
        databaseFile: name,
        files: result.files + 1,
        bytes: result.bytes + database.size,
        skipped: result.skipped + (outcome === 'skipped' ? 1 : 0),
        replaced: result.replaced + (outcome === 'replaced' ? 1 : 0),
      };
    }
    return result;
  }

  /**
   * FL-721: a backed-up key file never replaces a live one (it may hold newer secrets, or a new key pair
   * that items sealed since need). It goes to the replaced folder instead, where the recovery CLI can
   * still use it for the backed-up items. The same plan on a resumed restore decides the same way.
   */
  private async keyFileTarget(
    file: CloudBackupRestoreFile,
    options: { mediaLocation: string; operationId: string },
  ): Promise<CloudBackupRestoreFile> {
    if (file.role !== LOCKED_KEY_BACKUP_ROLE || !file.inPlace) {
      return file;
    }
    const live = await this.sha256Of(file.target);
    if (live === null || live === file.sha256) {
      return file;
    }
    return {
      ...file,
      target: join(
        options.mediaLocation,
        RESTORE_REPLACED_FOLDER,
        options.operationId,
        'locked-keys',
        basename(file.target),
      ),
      inPlace: false,
    };
  }

  /**
   * One file: left alone when it is already there with the backed-up content; otherwise whatever is there
   * is moved aside only after the object has been downloaded and verified beside the target.
   */
  private async restoreFile(
    key: string,
    file: CloudBackupRestoreFile,
    options: {
      mediaLocation: string;
      operationId: string;
      publish?: OwnerRestorePublisher;
      read: BackupObjectReader;
      stageBesideTarget?: boolean;
      /** FL-1333: how an earlier attempt of this restore counted its publication of this file, if it began one. */
      publishedEarlier?: 'written' | 'replaced';
      /** FL-1333: saves an owner publication of this file before it begins; throws to stop the restore. */
      beforePublish?: (outcome: 'written' | 'replaced') => Promise<void>;
    },
  ): Promise<'written' | 'skipped' | 'replaced'> {
    const download = options.read;
    if (options.publish) {
      if (options.stageBesideTarget) await options.publish(file, '', () => Promise.resolve('skipped'), 'inspect');
      // FL-1320: the thumbnails folder can be a drive of its own, and a rename cannot cross drives, so a
      // thumbnail is staged beside its target rather than in the restore folder.
      const staged = options.stageBesideTarget
        ? join(dirname(file.target), `.buddy-restore-${randomUUID()}.tmp`)
        : isInside(join(options.mediaLocation, StorageFolder.Thumbnails), file.target)
          ? join(dirname(file.target), `.cloud-restore-${randomUUID()}.tmp`)
          : join(options.mediaLocation, RESTORE_FOLDER, options.operationId, 'staging', randomUUID());
      this.storage.mkdirSync(dirname(staged));
      try {
        const downloaded = await download(key, staged, file.sha256);
        if (downloaded.size !== file.size || downloaded.sha256 !== file.sha256) {
          throw new Error('Owner restore staging size or checksum mismatch');
        }
        // Preflight is not a file outcome and must never enter checkpoint/result accounting.
        await options.publish(file, staged, () => Promise.resolve('skipped'), 'inspect');
        const hash = async (target: string) => (await this.crypto.hashFile(target, 'sha256')).toString('hex');
        const evidence = await captureOwnerRestoreFile(file.target, hash);
        const stagedEvidence = await captureOwnerRestoreFile(staged, hash);
        if (stagedEvidence.sha256 !== file.sha256 || stagedEvidence.size !== BigInt(file.size))
          throw new Error('Owner restore staging size or checksum mismatch');
        if (evidence.sha256 !== file.sha256) {
          await options.beforePublish?.(evidence.sha256 === null ? 'written' : 'replaced');
        }
        const outcome = await options.publish(
          file,
          staged,
          async () => {
            await assertOwnerRestoreFile(staged, stagedEvidence.identity);
            await assertOwnerRestoreFile(file.target, evidence.identity);
            const present = evidence.sha256;
            if (present === file.sha256) return 'skipped';
            if (present !== null) {
              // Each owner replacement keeps its own aside copy, including a replay of the same operation.
              await this.moveAside(
                file.target,
                options.mediaLocation,
                join(options.operationId, file.assetId ?? 'item', randomUUID()),
                options.stageBesideTarget,
              );
            }
            this.storage.mkdirSync(dirname(file.target));
            await assertOwnerRestoreFile(file.target, null);
            await assertOwnerRestoreFile(staged, stagedEvidence.identity);
            // A file that appeared since the checks above is never replaced.
            await retainFile(staged, file.target);
            if (options.stageBesideTarget) await flushBuddyDirectory(dirname(file.target));
            // FL-1333: a hard link keeps the staged file's identity. A drive without hard links (or staging on
            // another drive) gets a copy with its own identity, kept only as one file of the staged size holding
            // exactly the checked bytes; anything else is refused. The published file's identity is the evidence
            // from here on.
            stagedEvidence.identity = await assertOwnerRestorePublished(file.target, stagedEvidence, file.sha256, hash);
            return present === null ? 'written' : 'replaced';
          },
          'publish',
        );
        // FL-1333: an earlier attempt that published this file and stopped before counting it finds the checked
        // bytes there now; it is counted as that publication, not as skipped
        return outcome === 'skipped' && options.publishedEarlier && evidence.sha256 === file.sha256
          ? options.publishedEarlier
          : outcome;
      } finally {
        // A refused guard must never leave verified bytes at the public/current destination.
        if (await this.storage.checkFileExists(staged)) await this.storage.unlink(staged);
      }
    }
    const lockedKey = file.role === LOCKED_KEY_BACKUP_ROLE;
    const present = await this.sha256Of(file.target);
    if (present === file.sha256) {
      if (lockedKey) {
        await chmod(file.target, 0o600);
      }
      return 'skipped';
    }
    if (lockedKey) {
      // FL-721: the key folder is the server's alone before anything is staged in it
      await mkdir(dirname(file.target), { recursive: true, mode: 0o700 });
      await chmod(dirname(file.target), 0o700);
    } else {
      this.storage.mkdirSync(dirname(file.target));
    }
    const staged = join(dirname(file.target), `.cloud-restore-${randomUUID()}.tmp`);
    try {
      const downloaded = await download(key, staged, file.sha256);
      if (downloaded.size !== file.size || downloaded.sha256 !== file.sha256) {
        throw new Error('Restore staging size or checksum mismatch');
      }
      if (lockedKey) {
        await chmod(staged, 0o600);
      }
      if (present !== null) {
        await this.moveAside(file.target, options.mediaLocation, join(options.operationId, randomUUID()));
      }
      // Staging is beside the target: a link publishes it atomically without replacing a new occupant. On a drive
      // without hard links (FL-1347) it is copied instead, never over a file, and the staged file goes only once the
      // copy holds the same bytes, as an owner restore places its files.
      await retainFile(staged, file.target);
      if (lockedKey) {
        await chmod(file.target, 0o600);
      }
    } catch (error) {
      if (error instanceof VaultFileError && error.reason === 'missing') {
        throw new Error(`The backup copy of ${key} is missing from the bucket. The restore stopped before it.`, {
          cause: error,
        });
      }
      if (error instanceof VaultFileError && error.reason === 'damaged') {
        throw new Error(`The backup copy of ${key} does not match its checksum. The restore stopped before it.`, {
          cause: error,
        });
      }
      throw error;
    } finally {
      if (await this.storage.checkFileExists(staged)) await this.storage.unlink(staged);
    }
    return present === null ? 'written' : 'replaced';
  }

  private async sha256Of(path: string): Promise<string | null> {
    if (!(await this.storage.checkFileExists(path))) {
      return null;
    }
    return (await this.crypto.hashFile(path, 'sha256')).toString('hex');
  }

  /** Move a file that is in the way to the replaced folder, keeping its path below the media folder. */
  private async moveAside(path: string, mediaLocation: string, operationId: string, besideTarget = false) {
    const below = isInside(mediaLocation, path) ? relative(resolve(mediaLocation), resolve(path)) : basename(path);
    const target = besideTarget
      ? join(dirname(path), `.${basename(path)}.buddy-rollback-${randomUUID()}`)
      : join(mediaLocation, RESTORE_REPLACED_FOLDER, operationId, below);
    this.storage.mkdirSync(dirname(target));
    // Never replaces a file already at the aside name, and removes the original only once the copy checks.
    await retainFile(path, target);
    if (besideTarget) await flushBuddyDirectory(dirname(path));
    this.logger.log(`Cloud backup restore ${operationId}: moved ${path} aside to ${target}`);
  }
}

/**
 * FL-721: how many of the items a restore put back have an original encrypted with a key that this
 * server's key file for their owner does not open (spec §9: they turned encryption off and on again
 * since the backup). Counted once each, so the restore can say so rather than leave them unreadable.
 */
export async function countEncryptedWithOlderKey(
  files: CloudBackupRestoreFile[],
  mediaLocation: string,
): Promise<number> {
  let live: Set<string> | undefined;
  const counted = new Set<string>();
  for (const file of files) {
    if (!file.assetId || file.role !== 'original' || !file.inPlace || counted.has(file.assetId)) {
      continue;
    }
    if (!(await isLockedFile(file.target).catch(() => false))) {
      continue;
    }
    live ??= await liveLockedKeyIds(mediaLocation);
    if (await isEncryptedWithOlderKey(file.target, live)) {
      counted.add(file.assetId);
    }
  }
  return counted.size;
}
