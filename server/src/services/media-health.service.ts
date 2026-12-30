import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import path from 'node:path';
import type { Transaction } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  FileProblemDto,
  FileProblemFolderDto,
  FileProblemListQueryDto,
  FileProblemLookInDto,
  FileProblemPageDto,
  FileProblemRowDto,
} from 'src/dtos/file-problem.dto.js';
import type {
  LostOriginalsCheckedDto,
  LostOriginalsQueryDto,
  LostOriginalsResponseDto,
} from 'src/dtos/lost-originals.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { DB } from 'src/schema/index.js';
import type { LostOriginalRestore } from 'src/services/cloud-backup-lost-original.js';
import type { JobOf } from 'src/types.js';
import type { FileStep, FindingStep, FixState, NewFileStep } from 'src/utils/file-steps.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  CORRUPT_DELETE_STATUSES,
  CORRUPT_MEDIA_DELETE_CONFIRM_TEXT,
  CORRUPT_MEDIA_DELETE_RECENT_MS,
  MediaHealthActivityResponse,
  MediaHealthBulkActionDto,
  MediaHealthBulkResponseDto,
  MediaHealthCandidateResponse,
  MediaHealthChooseCandidatesDto,
  MediaHealthDeleteCorruptDto,
  MediaHealthItemResponse,
  MediaHealthListQueryDto,
  MediaHealthListResponseDto,
  MediaHealthLocateDto,
  MediaHealthOperationDto,
  MediaHealthRecoverDto,
  MediaHealthRepairDto,
  MediaHealthRepairPreviewDto,
  MediaHealthRepairPreviewResponseDto,
  MediaHealthRepairResponseDto,
  MediaHealthRootResponse,
  MediaHealthRootsResponseDto,
  MediaHealthRunResponseDto,
  MediaHealthScanDto,
  MediaHealthScanResponseDto,
  MediaHealthSummaryQueryDto,
  MediaHealthSummaryResponseDto,
  NEEDS_ATTENTION_MEDIA_HEALTH_STATUSES,
} from 'src/dtos/media-health.dto.js';
import {
  AssetVisibility,
  CacheControl,
  ChecksumAlgorithm,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
  MediaOperationBulkAction,
  MediaOperationDestination,
  MediaOperationItemStatus,
  MediaOperationKind,
  MediaOperationStatus,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SharpOperationError } from 'src/queue/sharp-pool.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FoundFile, FoundFileRepository, isLeftAsDeleted } from 'src/repositories/found-file.repository.js';
import { ICloudSyncRepository } from 'src/repositories/icloud-sync.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  FileProblemRecord,
  MediaHealthAsset,
  MediaHealthCandidate,
  MediaHealthFinding,
  MediaHealthRepository,
  MediaHealthRun,
  ReplaceRepairedOriginal,
  UndoFileFix,
  UndoFileFixResult,
  UpsertMediaHealthFinding,
} from 'src/repositories/media-health.repository.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import {
  PhysicalFileTrashEntry,
  PhysicalFileTrashRepository,
} from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { CloudBackupService } from 'src/services/cloud-backup.service.js';
import { MediaIntegrityService, validateInTurn } from 'src/services/media-integrity.service.js';
import { MediaOperationService } from 'src/services/media-operation.service.js';
import { BulkMediaHealthEntry, BulkOperationItem, bulkErrorMessage } from 'src/utils/bulk-operation.js';
import { getConfig } from 'src/utils/config.js';
import { isAssetChecksumConstraint } from 'src/utils/database.js';
import { asDateTimeString } from 'src/utils/date.js';
import {
  BUSY_RETRY_DELAYS_MS,
  FIX_RUNNING_WAIT_MS,
  FIX_WAIT_MS,
  MAX_BACKUP_WAITS,
  MAX_DRIVE_WAITS,
  REPAIR_ENGINE,
  checkedStep,
  folderFacts,
  isOldRepair,
  repairResult,
} from 'src/utils/file-fix.js';
import {
  FileCause,
  classifyFileProblem,
  isJpegFileName,
  nextFixAction,
  readFileShape,
} from 'src/utils/file-problem.js';
import { isActivePhone, phoneName } from 'src/utils/file-steps.js';
import { fileIdentity, moveFileWithin, verifyStoredCopy } from 'src/utils/file-trash.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { JPEG_REPAIR_EXTENSIONS, type JpegRepairResult } from 'src/utils/jpeg-repair.js';
import { isLockedPath, lockedPathState } from 'src/utils/locked-read.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import {
  MediaHealthLocateSnapshot,
  MediaHealthOperationSnapshot,
  MediaHealthRunState,
  MediaHealthScanResult,
  mediaHealthActivityAction,
  mediaHealthOperationLabel,
  parseMediaHealthSnapshot,
} from 'src/utils/media-health-operation.js';
import {
  FileDigests,
  LIBRARY_CARE_FOLDER,
  MANAGED_ROOT_ID,
  MediaHealthRoot,
  isPathWithin,
  libraryRootId,
  publishVerifiedCopy,
  recoveryRootId,
  resolveInsideRoot,
  retainFile,
  rootForPath,
  rootKindOf,
} from 'src/utils/media-health-roots.js';
import { getErrorMessage } from 'src/utils/media-health.js';
import { ACTIVE_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { isFileRootReachable, pathState } from 'src/utils/storage-reach.js';

const MEDIA_HEALTH_PAGE_SIZE = 100;
/** FL-2458: missing photos with a known copy that are asked for at a time each night. */
const KNOWN_COPY_PAGE_SIZE = 500;
const MANAGED_LOOKUP_MAX_ENTRIES = 10_000;
const MANAGED_LOOKUP_MAX_BYTES = 10 * 1024 ** 3;
/**
 * Library Care's own folder for published recovery copies (FL-69). Hidden, so the untracked-file
 * crawler never adopts a copy that is not committed yet.
 */
const RECOVERY_FOLDER = LIBRARY_CARE_FOLDER;
/** A repair as the reviewer sees it: whether every detail the original carried is in the result. */
type RepairOutcome = Omit<JpegRepairResult, 'metadataLost'> & { metadataKept: boolean };
/** A photo, any account's, with the contents of a found file. */
type ChecksumMatch = Awaited<ReturnType<AssetRepository['getByChecksumsForAnyOwner']>>[number];
/** What became of an untracked media file once its contents were read (FL-1532). */
export type UntrackedBack = { outcome: 'back'; assetId: string; ownerId: string; previousPath: string };
export type UntrackedPlacement =
  | UntrackedBack
  /** FL-2458: `ownerId` is set when the copy is of another account's photo. */
  | { outcome: 'spare'; assetId?: string; ownerId?: string }
  | { outcome: 'added'; assetId: string }
  | { outcome: 'no-owner' }
  /**
   * FL-2458: the folder's own account permanently deleted this photo, so it is not added by itself. `ownerId` is set
   * in a folder no account uses: the account that deleted the photo while it was Locked.
   */
  | { outcome: 'was-deleted'; ownerId?: string }
  /** FL-2458: the file may only be matched and no photo has its contents, or it changed since it was read. */
  | { outcome: 'no-match' }
  | { outcome: 'over-limit' }
  /** FL-1537: named like a photo, but it does not decode. */
  | { outcome: 'wont-open' };

/** Records a file that went back under a photo; false when a person decided about the file meanwhile. */
type RecordBack = (back: UntrackedBack, transaction: Transaction<DB>) => Promise<boolean>;
/** Takes back a restore that could not be recorded. */
class BackNotRecorded extends Error {}
const backUnder = ({ id, ownerId, originalPath }: ChecksumMatch): UntrackedBack => ({
  outcome: 'back',
  assetId: id,
  ownerId,
  previousPath: originalPath,
});

/** The cron that starts every account's scheduled incremental health scan (Library care settings). */
export const LIBRARY_CARE_HEALTH_SCAN_CRON = 'libraryCareHealthScan';

type DurableScan = { missingRunId: string; corruptRunId: string; operationId: string };

/**
 * How long the scheduled scans take to read every original once (FL-69, FL-1534). An incremental scan
 * only rechecks assets whose record changed, so an original removed or damaged on disk later, with no
 * change to its record, would never be found. Each scheduled scan therefore also reads a share of the
 * library, in id order, carrying on where the scan before stopped: the share that fell due since that
 * scan, so every original is read once in this long and never the whole library in one night.
 * ponytail: a fixed four weeks. Make it a Library care setting when someone needs another pace.
 */
export const LIBRARY_CARE_FULL_SCAN_INTERVAL_MS = 4 * 7 * 24 * 60 * 60 * 1000;
/**
 * FL-1534: the fixes' shared search waits for the account's scheduled scan to finish, so everything that
 * scan finds missing is looked for in one walk of storage. It looks again this often, and stops waiting
 * for a scan that has been going for longer than `SEARCH_WAITS_FOR_SCAN_MS`.
 */
const SEARCH_AFTER_SCAN_DELAY_MS = 10 * 60_000;
const SEARCH_WAITS_FOR_SCAN_MS = 12 * 60 * 60_000;
/** FL-1534: files of a walk whose records are asked for in one go. */
const LOOKUP_CHUNK = 200;

/** Run states that mean "a job is still working on this". */
const OPEN_RUN_STATES: ReadonlySet<string> = new Set(['running', 'paused', 'retrying']);
/** A trash job is created just after its findings are queued; leave them this long before releasing them. */
const TRASH_QUEUE_GRACE_MS = 10 * 60_000;
/**
 * An untracked file written this recently may be an upload still streaming into its final path (a
 * classic multipart upload goes straight to `upload/<user>/xx/yy/<uuid>.<ext>`). The next scan sees
 * it once it has settled, as a tracked row or as a leftover of an aborted upload.
 */
const UNTRACKED_FILE_SETTLE_MS = 5 * 60_000;

type CandidateValidation = {
  status: MediaHealthStatus;
  score: number | null;
  evidence: Record<string, unknown>;
  resolution: Record<string, unknown>;
  /** FL-1337: the decoder's own words, for telling the cause. Never stored. */
  message?: string;
};

type FixJob = JobOf<JobName.MediaHealthFixAsset>;
/**
 * How a fix leaves the finding a relink or recovery writes (FL-1337): its state, and the history the
 * write adds. `kept` is the step for the previous file once it is in its kept place; it carries what
 * Undo needs.
 */
type FixWrite = {
  evidence: Record<string, unknown>;
  steps: FindingStep[];
  kept?: (retainedPath: string, after: { originalPath: string; checksum: string }) => FindingStep;
  /** FL-2463: automatic restore from a search: refused inside the transaction if a person kept or undid the photo. */
  unlessKept?: boolean;
};
/** What a history step says about the backup it asked: Cloud Backup, kept since its oldest backup began. */
const backupFacts = ({ since }: LostOriginalRestore) => ({ backup: 'cloud', ...(since && { since }) });

/** A missing photo's original went back; its owner can undo it from Damaged and Missing Files or Found Files. */
const putBackStep = (facts: Record<string, unknown>, undo?: Record<string, unknown>): FindingStep => ({
  step: 'put-back',
  outcome: 'ok',
  facts,
  ...(undo && { undo }),
});

const isOpenFinding = (finding: Pick<MediaHealthFinding, 'resolvedAt' | 'dismissedAt'>) =>
  !finding.resolvedAt && !finding.dismissedAt;

/** Open damage that a file with the photo's own contents puts right. */
const wantsOriginal = (finding: MediaHealthFinding) =>
  finding.category === MediaHealthCategory.Corrupt &&
  isOpenFinding(finding) &&
  (finding.resolution as Record<string, unknown> | null)?.reuploadRecommended === true;

/** A person undid a fix. With `redo` Library care undid an old repair itself, to make it again. */
const isUndoneByPerson = ({ step, facts }: Pick<FileStep, 'step' | 'facts'>) =>
  step === 'undone' && facts?.redo !== true;

/**
 * FL-1362: a person's fix that a newer Try again replaced. Each Try again records its `retryId` with `retriedAt`;
 * the latest one recorded is the fix that runs.
 */
const isReplacedTry = (job: FixJob, open: MediaHealthFinding[]) => {
  if (job.from !== 'person') return false;
  let latest: { at: string; id: string } | undefined;
  for (const { evidence } of open) {
    const { retriedAt: at, retryId: id } = (evidence ?? {}) as Record<string, unknown>;
    if (typeof at === 'string' && typeof id === 'string' && (!latest || at > latest.at)) latest = { at, id };
  }
  return !!latest && latest.id !== job.retry;
};

/** Damaged and missing files (FL-1337 ruling 1): the fix states of Fixed for you, and of Needs you. */
const FIXED_FILE_STATES: ReadonlySet<string> = new Set<FixState>(['repaired', 'part-saved', 'found-again', 'restored']);
const NEEDS_FILE_STATES: ReadonlySet<string> = new Set<FixState>([
  'missing',
  'waiting-phone',
  'cant-repair',
  'couldnt-check',
]);
/** Review Focus 3: the photo is not as the fix left it, so Undo changes nothing. */
const UNDO_CHANGED = "This photo changed since Frameleaf fixed it, so it can't be undone.";
/** Task 11b: a photo that is Locked now keeps the file it has; Undo moves nothing. */
const UNDO_LOCKED = "This photo is locked, so this fix can't be undone.";
/** FL-2160: another photo now shares the restored file via Universal Storage. */
const UNDO_DUPLICATE = "Another photo in this library is the same file, so this can't be undone.";
/** Task 11b: the damaged file a repair kept, for its owner to download. */
const NO_KEPT_FILE = "Frameleaf didn't keep a damaged file for this photo.";
const KEPT_FILE_LOCKED = "This photo is locked, so the damaged file Frameleaf kept can't be downloaded.";
/** FL-1364: the photo is out of Locked, but the file Frameleaf kept of it is still sealed (its drive was away). */
const KEPT_FILE_SEALED = "The damaged file Frameleaf kept can't be opened yet. Frameleaf will try again; try later.";
const UNDO_KEPT_SEALED =
  "A file Frameleaf kept for this photo can't be opened yet, so this fix can't be undone now. Frameleaf will try again; try later.";
const NOTHING_TO_UNDO = 'There is nothing to undo for this photo.';
const OWNER_ONLY = "Only the photo's owner can do that.";
/** F2: the Upload drive, which holds Library care's folder, is not there. */
const COPIES_DRIVE_AWAY = "Frameleaf can't reach the drive that keeps its copies right now. Try again later.";
/** Review Focus 5: a photo's open problem is the one the list and Undo go by. */
const OTHER_PROBLEM_OPEN = "This photo has another problem open, so this fix can't be undone yet.";
/** Facts kept for the server's own bookkeeping, never sent: which session reported, and the app's device id. */
const UNSHOWN_FACTS: ReadonlySet<string> = new Set(['session', 'deviceId']);
const shownFacts = (facts: Record<string, unknown> | null | undefined) =>
  Object.fromEntries(Object.entries(facts ?? {}).filter(([key]) => !UNSHOWN_FACTS.has(key)));
/** One fix as Undo reads it from the step that recorded it (FL-1337, design §5). */
type FixToUndo = {
  kind: 'repair' | 'relink' | 'restore';
  stepId?: string;
  /** The file the photo used before the fix. */
  previousPath: string;
  /** The photo's file right after the fix, and its checksum (hex) when recorded. */
  originalPath: string;
  checksum?: string;
  /** A restore: where the changed file that was at the photo's path was moved aside. */
  retainedPath?: string;
};
const UNDO_KINDS: ReadonlySet<string> = new Set(['repair', 'relink', 'restore']);

/** A validation that could not reach a verdict (busy, timed out, out of resources): no change this time. */
type BusyValidation = { busy: true; candidate: CandidateValidation };

const BUSY_REASONS: ReadonlySet<string> = new Set([
  'validation_busy',
  'io_failed',
  'decoder_unavailable',
  'decoder_resource_limit',
  'file_changed',
]);

type ManagedSearchProgress = NonNullable<JobOf<JobName.MediaHealthLocateMissing>['managedSearch']>;

/** A file a search came across: where it is, and the size and modified time it has now. */
type FileOnDisk = { path: string; size: number; mtime: Date };
/** What is known of a file's contents: one digest from a photo's record, or both from a read. */
type KnownDigests = { sha1?: Buffer; sha256?: Buffer };
/** The digests a search looks for, by missing photo. */
type SearchTargets = {
  byAsset: Map<string, { asset: MediaHealthAsset; sha1: Buffer[]; sha256: Buffer[] }>;
  sha1: Map<string, string[]>;
  sha256: Map<string, string[]>;
};

/**
 * FL-1534: whether a missing photo has to be looked for among files of every size: it records a digest
 * to find it by, and no size that goes with that digest. One with no digest at all can be found by
 * nothing, and one whose digests and size come from the same read has its size; neither widens the search.
 */
const hasUnknownSizeTarget = (
  target: { asset: MediaHealthAsset; sha1: Buffer[]; sha256: Buffer[] } | undefined,
  stored: { sha1: Buffer; sha256: Buffer } | undefined,
) => {
  if (!target || (target.sha1.length === 0 && target.sha256.length === 0)) {
    return false;
  }
  if (!stored) {
    return true;
  }
  const { checksum, checksumAlgorithm } = target.asset;
  return checksumAlgorithm === ChecksumAlgorithm.sha1File
    ? !checksum.equals(stored.sha1)
    : checksumAlgorithm === ChecksumAlgorithm.sha256File
      ? !checksum.equals(stored.sha256)
      : false;
};

/** The missing photos a file with these digests is the original of, and by which digest. */
const matchTargets = (targets: SearchTargets, digests: KnownDigests) =>
  [
    ...(digests.sha1 ? (targets.sha1.get(digests.sha1.toString('hex')) ?? []) : []).map((assetId) => ({
      assetId,
      algorithm: 'sha1' as const,
    })),
    ...(digests.sha256 ? (targets.sha256.get(digests.sha256.toString('hex')) ?? []) : []).map((assetId) => ({
      assetId,
      algorithm: 'sha256' as const,
    })),
  ].filter(({ assetId }) => {
    const target = targets.byAsset.get(assetId);
    // a digest the file is known by must be one the photo records, whenever the photo records any
    return (
      !!target &&
      !(digests.sha1 && target.sha1.length > 0 && target.sha1.every((digest) => !digest.equals(digests.sha1!))) &&
      !(digests.sha256 && target.sha256.length > 0 && target.sha256.every((digest) => !digest.equals(digests.sha256!)))
    );
  });

/** One step of a search for originals (FL-69): what it covered, and where to carry on from. */
export type MediaHealthLocateStep = {
  checkedAssets: number;
  foundAssets: number;
  continuation?: ManagedSearchProgress;
  /** FL-1337: the findings this step checked, so a Look in a folder speaks only for what it searched. */
  checkedIds?: string[];
};

/** One page of an owner's durable scan (FL-69). */
export type MediaHealthScanPage = {
  checked: number;
  missing: number;
  corrupt: number;
  lastId: string | null;
};

/**
 * The status a dismissed finding goes back to (FL-69, UT-2): the one the dismissal recorded, when it
 * still needs a decision. A finding dismissed while queued for the trash is confirmed damage again.
 */
const reopenedStatus = (value: unknown): MediaHealthStatus | undefined => {
  if (value === MediaHealthStatus.TrashQueued || value === MediaHealthStatus.DeleteQueued) {
    return MediaHealthStatus.CorruptConfirmed;
  }
  return NEEDS_ATTENTION_MEDIA_HEALTH_STATUSES.includes(value as MediaHealthStatus)
    ? (value as MediaHealthStatus)
    : undefined;
};

/** The digest an original's own checksum records, when it is a file checksum. */
const expectedDigest = (asset: Pick<MediaHealthAsset, 'checksum' | 'checksumAlgorithm'>) =>
  asset.checksumAlgorithm === ChecksumAlgorithm.sha1File
    ? { sha1: asset.checksum }
    : asset.checksumAlgorithm === ChecksumAlgorithm.sha256File
      ? { sha256: asset.checksum }
      : undefined;

const hex = (digest: Buffer | null | undefined) => (digest ? Buffer.from(digest).toString('hex') : null);

/**
 * The checksums recorded for an original (FL-69), which any copy must match exactly: the asset's
 * own file checksum, and the fork's recorded digests of the file where there are any. A path
 * checksum (external libraries before FL-69) says nothing about the file and is left out.
 */
export const expectedChecksums = (
  asset: Pick<MediaHealthAsset, 'checksum' | 'checksumAlgorithm'>,
  sidecar?: { sha1: Buffer | null; sha256: Buffer | null },
): Array<{ algorithm: 'sha1' | 'sha256'; value: string }> => {
  const byAlgorithm = new Map<'sha1' | 'sha256', string>();
  if (asset.checksumAlgorithm === ChecksumAlgorithm.sha1File && hex(asset.checksum)) {
    byAlgorithm.set('sha1', hex(asset.checksum)!);
  }
  if (asset.checksumAlgorithm === ChecksumAlgorithm.sha256File && hex(asset.checksum)) {
    byAlgorithm.set('sha256', hex(asset.checksum)!);
  }
  for (const algorithm of ['sha1', 'sha256'] as const) {
    const value = hex(sidecar?.[algorithm]);
    if (value && !byAlgorithm.has(algorithm)) {
      byAlgorithm.set(algorithm, value);
    }
  }
  return (['sha1', 'sha256'] as const)
    .filter((algorithm) => byAlgorithm.has(algorithm))
    .map((algorithm) => ({ algorithm, value: byAlgorithm.get(algorithm)! }));
};

const outcome = (
  id: string,
  status: MediaOperationItemStatus,
  reasonKey?: string,
  message?: string,
): BulkOperationItem => ({
  id,
  status,
  ...(reasonKey && { reasonKey }),
  ...(message && { message }),
});

/** The finding changed since it was reviewed: a business answer, so it is not retried automatically. */
const changed = (id: string, message: string) =>
  outcome(id, MediaOperationItemStatus.Skipped, 'frameleaf_bulk_reason_media_health_changed', message);

/** The copy could not be proven to be the original. Also final. */
const unverified = (id: string, message: string) =>
  outcome(id, MediaOperationItemStatus.Skipped, 'frameleaf_bulk_reason_media_health_unverified', message);

/** Something went wrong that may not happen again (a busy disk, a timeout): retried once. */
const transient = (id: string, message: string) =>
  outcome(id, MediaOperationItemStatus.Failed, 'frameleaf_bulk_reason_failed', message);

/** The dialog reads the code to say the photo is fine, not that a repair failed (FL-2111). */
const nothingToRepair = () =>
  new BadRequestException({
    message: 'This photo isn’t damaged, so there is nothing to repair',
    code: 'nothing_to_repair',
  });

@Injectable()
export class MediaHealthService {
  constructor(
    private logger: LoggingRepository,
    private assetRepository: AssetRepository,
    private cryptoRepository: CryptoRepository,
    private eventRepository: EventRepository,
    private forkSchemaRepository: AssetChecksumRepository,
    private jobRepository: JobRepository,
    private libraryRepository: LibraryRepository,
    private mediaHealthRepository: MediaHealthRepository,
    private mediaRepository: MediaRepository,
    private physicalFileRepository: PhysicalFileRepository,
    private storageRepository: StorageRepository,
    private userRepository: UserRepository,
    private integrityService: MediaIntegrityService,
    private configRepository: ConfigRepository,
    private mediaOperationRepository: MediaOperationRepository,
    private mediaOperationService: MediaOperationService,
    private cronRepository: CronRepository,
    private databaseRepository: DatabaseRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private cloudBackupService: CloudBackupService,
    private sessionRepository: SessionRepository,
    private iCloudSyncRepository: ICloudSyncRepository,
    private foundFileRepository: FoundFileRepository,
    private physicalFileTrashRepository: PhysicalFileTrashRepository,
  ) {
    this.logger.setContext(MediaHealthService.name);
  }

  private scheduleLock = false;

  /** The Library care settings (FL-69, settings-catalog.mjs:905-977) as saved now. */
  async careSettings({ withCache = true }: { withCache?: boolean } = {}) {
    const config = await getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      },
      { withCache },
    );
    return config.libraryCare;
  }

  /**
   * "Schedule incremental health scans" (Library care → Media health & integrity). One server holds
   * the schedule, as the integrity checks do; each tick starts every account's durable scan.
   */
  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit({ newConfig: { libraryCare } }: ArgOf<'ConfigInit'>) {
    this.scheduleLock = await this.databaseRepository.tryLock(DatabaseLock.LibraryCareSchedule);
    if (!this.scheduleLock) {
      return;
    }
    this.cronRepository.create({
      name: LIBRARY_CARE_HEALTH_SCAN_CRON,
      expression: libraryCare.healthScanCronExpression,
      onTick: () => handlePromiseError(this.startScheduledScans(), this.logger),
      // FL-363: the overnight schedule's "Check files" step starts the health scans
      start: false,
    });
    handlePromiseError(this.queueOldRepairs(), this.logger);
  }

  /**
   * Repairs an older repair engine made are made again (`REPAIR_ENGINE`): each photo's fix undoes the old
   * repair and treats the kept file afresh. Safe to ask at every start: a fix is one per photo, and a redone
   * repair carries the current engine's number.
   * ponytail: reads every settled damage finding at each start. Keep a flag in system metadata if that costs.
   */
  private async queueOldRepairs(): Promise<void> {
    const size = 1000;
    let queued = 0;
    for (let offset = 0; ; offset += size) {
      const page = await this.mediaHealthRepository.list({
        category: MediaHealthCategory.Corrupt,
        status: MediaHealthStatus.Resolved,
        size,
        offset,
      });
      for (const finding of page) {
        if (!isOldRepair(finding)) {
          continue;
        }
        await this.jobRepository.queue({
          name: JobName.MediaHealthFixAsset,
          data: { id: finding.assetId, from: 'check', redoRepair: true },
        });
        queued++;
      }
      if (page.length < size) {
        break;
      }
    }
    if (queued > 0) {
      this.logger.log(`Library care is repairing ${queued} photos again that an older version repaired`);
    }
  }

  /**
   * FL-2458: a photo that is still missing is fixed again when Frameleaf has come to know of a copy since, however
   * its last fix ended. Not while putting found photos back is switched off.
   */
  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyDatabaseCleanup(): Promise<void> {
    const { putBackFoundFiles } = await this.careSettings({ withCache: false });
    if (!putBackFoundFiles) {
      return;
    }
    let cursor: string | undefined;
    for (;;) {
      const ids = await this.mediaHealthRepository.getMissingWithKnownCopy(cursor, KNOWN_COPY_PAGE_SIZE);
      if (ids.length === 0) {
        return;
      }
      await this.jobRepository.queueAll(
        ids.map((id) => ({ name: JobName.MediaHealthFixAsset, data: { id, from: 'found' } })),
      );
      cursor = ids.at(-1);
    }
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({ newConfig: { libraryCare } }: ArgOf<'ConfigUpdate'>) {
    if (!this.scheduleLock) {
      return;
    }
    this.cronRepository.update({
      name: LIBRARY_CARE_HEALTH_SCAN_CRON,
      expression: libraryCare.healthScanCronExpression,
      // FL-363: the overnight schedule's "Check files" step starts the health scans
      start: false,
    });
  }

  /**
   * Start every account's scheduled health scan (FL-69). Incremental: an account whose last scan
   * completed is scanned for what changed since that scan began, and (FL-1534) for the share of the
   * library that fell due since, so files removed or damaged without any change to their records are
   * found too, a share at a time. One never scanned is scanned in full. Each is the same durable, checkpointed job as "Scan again", so an interrupted scan carries
   * on from its checkpoint, and an account with a scan already open keeps it instead of getting a
   * second one (a scan somebody paused stays paused). Returns how many accounts have a scan.
   */
  async startScheduledScans(options: { skipUntrackedRestore?: boolean } = {}): Promise<number> {
    const { healthScan } = await this.careSettings({ withCache: false });
    if (!healthScan) {
      return 0;
    }
    let scheduled = 0;
    for (const user of await this.userRepository.getList()) {
      try {
        const { changedSince, slice } = await this.scheduledScanScope(user.id);
        await this.mediaHealthRepository.withLibraryCareLock(user.id, () =>
          this.admitDurableScan(user.id, {
            changedSince,
            slice,
            scheduled: true,
            ...(options.skipUntrackedRestore && { skipUntrackedRestore: true }),
          }),
        );
        scheduled++;
      } catch (error) {
        this.logger.warn(`Scheduled Library Care scan for ${user.id} was not started: ${getErrorMessage(error)}`);
      }
    }
    return scheduled;
  }

  /**
   * What the account's next scheduled scan covers: nothing here for a full scan (never scanned), else
   * what changed since its last completed scan began, and the share of the library due since then
   * (FL-1534). The share carries on after the last one read and is as large as the time since the last
   * scan is of `LIBRARY_CARE_FULL_SCAN_INTERVAL_MS`, so the pace holds whatever the schedule is.
   */
  private async scheduledScanScope(
    ownerId: string,
  ): Promise<{ changedSince?: string; slice?: { after: string | null; to: string | null } }> {
    const { lastScanAt, lastSlice } = await this.lastCompletedScans(ownerId);
    if (!lastScanAt) {
      return {};
    }
    const total = await this.mediaHealthRepository.countScanAssets(ownerId);
    const due = Math.min(
      1,
      Math.max(0, Date.now() - new Date(lastScanAt).getTime()) / LIBRARY_CARE_FULL_SCAN_INTERVAL_MS,
    );
    // a share that reached the end completed a pass: the next one starts again from the beginning
    const after = lastSlice?.to ?? null;
    const to = await this.mediaHealthRepository.getScanSliceEnd(ownerId, after, Math.max(1, Math.ceil(total * due)));
    return { changedSince: lastScanAt, slice: { after, to } };
  }

  /**
   * When the account's last completed whole-library scan was started, and the share of the library the
   * most recent of them read (FL-1534), if any did.
   */
  private async lastCompletedScans(
    ownerId: string,
  ): Promise<{ lastScanAt?: string; lastSlice?: { after: string | null; to: string | null } }> {
    const { items } = await this.mediaOperationRepository.list({
      ownerId,
      kind: MediaOperationKind.MediaHealth,
      statuses: [MediaOperationStatus.Completed],
      includeDismissed: true,
      take: 20,
      skip: 0,
    });
    let lastScanAt: string | undefined;
    for (const operation of items) {
      try {
        const snapshot = parseMediaHealthSnapshot(operation.snapshot);
        // a scan of chosen photos (FL-737) says nothing about the rest of the library
        if (snapshot.mode !== 'scan' || snapshot.assetIds) {
          continue;
        }
        lastScanAt ??= asDateTimeString(operation.createdAt as unknown as Date);
        if (snapshot.slice) {
          return { lastScanAt, lastSlice: snapshot.slice };
        }
        if (!snapshot.changedSince) {
          // a full scan read everything: the shares start again from the beginning
          return { lastScanAt };
        }
      } catch {
        // an unreadable snapshot is not a scan this can count from
      }
    }
    return { lastScanAt };
  }

  async list(auth: AuthDto, dto: MediaHealthListQueryDto): Promise<MediaHealthListResponseDto> {
    const size = dto.size ?? MEDIA_HEALTH_PAGE_SIZE;
    const privacy = this.privacyFor(auth);
    const { ownerId } = this.scopeFor(auth, dto);
    const listOptions = {
      category: dto.category,
      ownerId,
      privacy,
      status: dto.status,
      ...(dto.needsAttention && { statuses: NEEDS_ATTENTION_MEDIA_HEALTH_STATUSES }),
    };
    const [findings, total, run] = await Promise.all([
      this.mediaHealthRepository.list({
        ...listOptions,
        size,
        offset: ((dto.page ?? 1) - 1) * size,
      }),
      this.mediaHealthRepository.count(listOptions),
      this.mediaHealthRepository.getLatestRun(dto.category, ownerId ?? auth.user.id),
    ]);
    const [assets, candidates, sidecars] = await Promise.all([
      this.mediaHealthRepository.getAssets(
        findings.map(({ assetId }) => assetId),
        ownerId,
        privacy,
      ),
      this.mediaHealthRepository.getCandidatesByHealthIds(findings.map(({ id }) => id)),
      this.mediaHealthRepository.getAssetChecksums(findings.map(({ assetId }) => assetId)),
    ]);

    const assetById = new Map(assets.map((asset) => [asset.id, asset]));
    const sidecarByAsset = new Map(sidecars.map((sidecar) => [sidecar.assetId, sidecar]));
    const candidatesByHealthId = this.groupCandidates(candidates);
    const rootsByOwner = await this.ownerRoots(assets.map(({ ownerId }) => ownerId));
    const searchRoots = await this.searchRoots();
    const buckets = new Map<string, MediaHealthListResponseDto['buckets'][number]>();

    for (const finding of findings) {
      const asset = assetById.get(finding.assetId);
      if (!asset) {
        continue;
      }

      // A path is shown within the finding owner's own storage (or their external library); a path in
      // somebody else's folder is described, never printed.
      const candidateRoots = rootsByOwner.get(asset.ownerId) ?? [];
      const isOwnedPath = asset.isExternal || this.isPathWithinRoots(finding.originalPath, candidateRoots);
      const originalPath = isOwnedPath ? finding.originalPath : 'Managed file in another user directory';
      const timeBucket = asset.localDateTime.toISOString().slice(0, 10);
      const bucket = buckets.get(timeBucket) ?? { timeBucket, count: 0, items: [] };
      const chosenCandidateId = (finding.resolution as Record<string, unknown> | null)?.chosenCandidateId;
      const evidence = this.findingEvidenceFor(finding.evidence, asset.isExternal ? null : candidateRoots, auth);
      bucket.items.push({
        id: finding.id,
        assetId: finding.assetId,
        category: finding.category,
        status: finding.status,
        severity: finding.severity,
        originalPath,
        originalFileName: finding.originalFileName,
        evidence,
        resolution: finding.resolution,
        checkedAt: asDateTimeString(finding.checkedAt),
        dismissedAt: finding.dismissedAt ? asDateTimeString(finding.dismissedAt) : null,
        resolvedAt: finding.resolvedAt ? asDateTimeString(finding.resolvedAt) : null,
        asset: mapAsset(isOwnedPath ? asset : { ...asset, originalPath }, { auth }),
        candidates: (candidatesByHealthId.get(finding.id) ?? []).map((candidate) =>
          this.mapCandidateForRoots(
            candidate,
            asset.isExternal ? null : candidateRoots,
            searchRoots,
            chosenCandidateId === candidate.id,
            auth,
          ),
        ),
        expectedChecksums: expectedChecksums(asset, sidecarByAsset.get(asset.id)),
        provenance: this.provenanceFor(evidence, finding, searchRoots),
      });
      bucket.count = bucket.items.length;
      buckets.set(timeBucket, bucket);
    }

    return { buckets: buckets.values().toArray(), total, run: run ? this.mapRun(run) : null };
  }

  /**
   * Library Care's queues and the state of the latest scan or search (FL-69).
   *
   * Counts use the list's own scope and privacy, so a number never reveals an item the list would
   * hide: another account's Locked media is never counted, and the reader's own only in their
   * unlocked session. The scan and recent jobs are always the reader's own; jobs are never shared.
   */
  async summary(auth: AuthDto, dto: MediaHealthSummaryQueryDto): Promise<MediaHealthSummaryResponseDto> {
    const privacy = this.privacyFor(auth);
    const { ownerId } = this.scopeFor(auth, dto);
    const runOwner = ownerId ?? auth.user.id;
    await this.releaseStaleTrashQueue();
    const [byStatus, duplicates, importReview, enrichmentPending, missingRun, corruptRun, jobs, bulk, care] =
      await Promise.all([
        this.mediaHealthRepository.countByStatus({ ownerId, privacy }),
        this.mediaHealthRepository.countDuplicateGroups({ ownerId, privacy }),
        // Import review is per account; across every account there is no single queue to open.
        ownerId ? this.mediaHealthRepository.countImportReview(ownerId) : Promise.resolve(null),
        this.mediaHealthRepository.countPendingMetadata({ ownerId, privacy }),
        this.mediaHealthRepository.getLatestRun(MediaHealthCategory.Missing, runOwner),
        this.mediaHealthRepository.getLatestRun(MediaHealthCategory.Corrupt, runOwner),
        this.mediaOperationRepository.list({
          ownerId: auth.user.id,
          kind: MediaOperationKind.MediaHealth,
          includeDismissed: true,
          take: 10,
          skip: 0,
        }),
        this.mediaOperationRepository.list({
          ownerId: auth.user.id,
          kind: MediaOperationKind.Bulk,
          includeDismissed: true,
          take: 30,
          skip: 0,
        }),
        this.careSettings(),
      ]);

    const countOf = (category: MediaHealthCategory, statuses: MediaHealthStatus[], rows = byStatus) =>
      rows
        .filter((row) => row.category === category && statuses.includes(row.status))
        .reduce((sum, row) => sum + row.count, 0);

    const latest = jobs.items[0];
    const runs =
      runOwner === auth.user.id
        ? await this.settleStaleRuns(latest, [missingRun, corruptRun])
        : [missingRun, corruptRun];
    const recent = [...jobs.items, ...bulk.items]
      .map((operation) => this.mapActivity(operation))
      .filter((item): item is MediaHealthActivityResponse => item !== null)
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 8);

    return {
      queues: {
        missing: countOf(MediaHealthCategory.Missing, [
          MediaHealthStatus.Missing,
          MediaHealthStatus.Candidate,
          MediaHealthStatus.Found,
        ]),
        missingVerified: countOf(MediaHealthCategory.Missing, [MediaHealthStatus.Found]),
        damagedConfirmed: countOf(MediaHealthCategory.Corrupt, [
          MediaHealthStatus.CorruptConfirmed,
          MediaHealthStatus.TrashQueued,
        ]),
        damagedSuspected: countOf(MediaHealthCategory.Corrupt, [MediaHealthStatus.CorruptSuspect]),
        damagedUnreadable: countOf(
          MediaHealthCategory.Corrupt,
          [MediaHealthStatus.CorruptConfirmed, MediaHealthStatus.TrashQueued, MediaHealthStatus.CorruptSuspect],
          byStatus.filter((row) => row.unreadable),
        ),
        unsupportedRaw: countOf(MediaHealthCategory.Corrupt, [MediaHealthStatus.UnsupportedRaw]),
        duplicates,
        importReview,
        enrichmentPending,
      },
      care: {
        healthScan: care.healthScan,
        checksumScan: care.checksumScan,
        integrityAudit: care.integrityAudit,
        rawRecovery: care.rawRecovery,
        duplicateReview: care.duplicateReview,
      },
      operation: latest ? this.mapOperationState(latest) : null,
      runs: {
        missing: runs[0] ? this.mapRun(runs[0]) : null,
        corrupt: runs[1] ? this.mapRun(runs[1]) : null,
      },
      recent,
      recoveryAvailable: auth.user.isAdmin && this.recoveryRoots().length > 0,
    };
  }

  /**
   * The locations a reader may search (FL-69). Everyone may search library storage and their own
   * external libraries. Recovery locations and other accounts' libraries are an administrator's:
   * they are server mounts, and their folder names are operator detail.
   */
  async getRoots(auth: AuthDto): Promise<MediaHealthRootsResponseDto> {
    const user = await this.userRepository.get(auth.user.id, {});
    const managedPaths = user
      ? [StorageCore.getFolderLocation(StorageFolder.Upload, user.id), StorageCore.getLibraryFolder(user)]
      : [];
    const roots: MediaHealthRootResponse[] = [
      { id: MANAGED_ROOT_ID, kind: 'managed', label: 'Library storage', paths: [...new Set(managedPaths)] },
    ];

    const libraries = await this.libraryRepository.getAll();
    for (const library of libraries) {
      if (library.ownerId === auth.user.id || auth.user.isAdmin) {
        roots.push({ id: libraryRootId(library.id), kind: 'library', label: library.name, paths: library.importPaths });
      }
    }

    if (auth.user.isAdmin) {
      for (const root of this.recoveryRoots()) {
        roots.push({ id: root.id, kind: 'recovery', label: root.label, paths: root.paths });
      }
    }

    return { roots };
  }

  /**
   * Record which verified copy a missing original should be relinked to (FL-69), when a search
   * found it in more than one place. Only exact checksum matches can be chosen; the choice is
   * checked again, with the file read again, when the relink runs.
   */
  async chooseCandidates(auth: AuthDto, dto: MediaHealthChooseCandidatesDto): Promise<MediaHealthBulkResponseDto> {
    const findings = await this.findingsFor(
      auth,
      dto.choices.map(({ findingId }) => findingId),
    );
    const findingById = new Map(findings.map((finding) => [finding.id, finding]));
    const candidates = this.groupCandidates(
      await this.mediaHealthRepository.getCandidatesByHealthIds(findings.map(({ id }) => id)),
    );

    const results: MediaHealthBulkResponseDto['results'] = [];
    for (const choice of dto.choices) {
      const finding = findingById.get(choice.findingId);
      const candidate = (candidates.get(choice.findingId) ?? []).find(({ id }) => id === choice.candidateId);
      if (!finding || finding.category !== MediaHealthCategory.Missing) {
        results.push({ id: choice.findingId, success: false, error: 'Finding is not available' });
        continue;
      }
      if (!candidate || candidate.status !== MediaHealthStatus.Found) {
        results.push({ id: choice.findingId, success: false, error: 'Only a verified exact copy can be chosen' });
        continue;
      }
      if (!auth.user.isAdmin && this.candidateRootKind(candidate) === 'recovery') {
        results.push({ id: choice.findingId, success: false, error: 'Location not available' });
        continue;
      }
      const saved = await this.mediaHealthRepository.setChosenCandidate(finding.id, candidate.id);
      results.push(
        saved
          ? { id: finding.id, success: true, status: finding.status }
          : { id: finding.id, success: false, error: 'Candidate changed; search again' },
      );
    }

    return { results };
  }

  /** An interactive read's privacy: hidden-content settings, and Locked media only when elevated (FL-34). */
  private privacyFor(auth: AuthDto) {
    return { ...getHiddenContentQueryOptions(auth), ...getLockedVisibilityOptions(auth) };
  }

  /**
   * Whose findings a Library Care request covers (FL-69). Undefined means every account, which only
   * an administrator may ask for; so may reviewing one other account. Privacy is applied on top.
   */
  private scopeFor(auth: AuthDto, dto: { ownerId?: string; allAccounts?: boolean }): { ownerId?: string } {
    const other = dto.allAccounts === true || (!!dto.ownerId && dto.ownerId !== auth.user.id);
    if (other && !auth.user.isAdmin) {
      throw new ForbiddenException('Only an administrator can review another account');
    }
    if (dto.allAccounts) {
      return { ownerId: undefined };
    }
    return { ownerId: dto.ownerId ?? auth.user.id };
  }

  /**
   * A run left open by a job that ended without its worker (FL-69): cancelled while still queued or
   * paused, or failed by the lease sweep. With no Library Care job running for the account, an open
   * run is settled to how its job ended, so the scan bar never shows a scan running for ever.
   */
  private async settleStaleRuns(
    latest: MediaOperation | undefined,
    runs: Array<MediaHealthRun | undefined>,
  ): Promise<Array<MediaHealthRun | undefined>> {
    if (latest && ACTIVE_MEDIA_OPERATION_STATUSES.includes(latest.status as MediaOperationStatus)) {
      return runs;
    }
    const cancelled = latest?.status === MediaOperationStatus.Cancelled;
    return Promise.all(
      runs.map(async (run) => {
        if (!run || !OPEN_RUN_STATES.has(run.status)) {
          return run;
        }
        const settled = await this.mediaHealthRepository.finishRun(run.id, {
          status: cancelled ? 'cancelled' : 'failed',
          error: cancelled ? null : (latest?.error ?? 'The job stopped before it finished'),
        });
        return settled ?? run;
      }),
    );
  }

  /** Release findings a trash job no longer holds (FL-69); see `releaseTrashQueued`. */
  private async releaseStaleTrashQueue() {
    const held = await this.mediaHealthRepository.getActiveTrashFindingIds();
    await this.mediaHealthRepository.releaseTrashQueued({
      keep: held,
      olderThan: new Date(Date.now() - TRASH_QUEUE_GRACE_MS),
    });
  }

  /**
   * The findings a request may act on: the reader's own, or — for an administrator — any account's.
   * Always with the reader's privacy, so another account's Locked media is never reachable here.
   */
  private findingsFor(auth: AuthDto, ids: string[]): Promise<MediaHealthFinding[]> {
    const ownerId = auth.user.isAdmin ? undefined : auth.user.id;
    return this.mediaHealthRepository.getByIds(ids, ownerId, this.privacyFor(auth));
  }

  /** Each owner's own storage folders, for deciding which paths may be printed. */
  private async ownerRoots(ownerIds: string[]): Promise<Map<string, string[]>> {
    const roots = new Map<string, string[]>();
    for (const ownerId of new Set(ownerIds)) {
      const user = await this.userRepository.get(ownerId, {});
      roots.set(ownerId, [
        StorageCore.getFolderLocation(StorageFolder.Upload, ownerId),
        StorageCore.getLibraryFolder({ id: ownerId, storageLabel: user?.storageLabel ?? null }),
      ]);
    }
    return roots;
  }

  /** The operator's recovery locations, as search roots. */
  private recoveryRoots(): MediaHealthRoot[] {
    return (this.configRepository.getEnv().storage.recoveryRoots ?? []).map((root) => ({
      id: recoveryRootId(root.path),
      kind: 'recovery' as const,
      label: root.label,
      paths: [root.path],
    }));
  }

  /**
   * Every location a candidate can come from, for attributing a path to its root: library storage of
   * every account, every external library and every recovery location. Used by background work and
   * for labelling; what a reader may search is `getRoots`.
   */
  private async searchRoots(): Promise<MediaHealthRoot[]> {
    const [users, libraries] = await Promise.all([this.userRepository.getList(), this.libraryRepository.getAll()]);
    return [
      {
        id: MANAGED_ROOT_ID,
        kind: 'managed',
        label: 'Library storage',
        paths: [
          ...new Set(
            users.flatMap((user) => [
              StorageCore.getFolderLocation(StorageFolder.Upload, user.id),
              StorageCore.getLibraryFolder(user),
            ]),
          ),
        ],
      },
      ...libraries.map((library) => ({
        id: libraryRootId(library.id),
        kind: 'library' as const,
        label: library.name,
        paths: library.importPaths,
      })),
      ...this.recoveryRoots(),
    ];
  }

  private mapOperationState(operation: MediaOperation): MediaHealthOperationDto {
    const snapshot = operation.snapshot as Record<string, unknown> | null;
    const iso = (value: unknown) => (value ? asDateTimeString(value as Date) : null);
    return {
      id: operation.id,
      mode: snapshot?.mode === 'locate' ? 'locate' : 'scan',
      status: operation.status as MediaOperationStatus,
      progress: operation.progress,
      processedUnits: Number(operation.processedUnits ?? 0),
      totalUnits:
        operation.totalUnits === null || operation.totalUnits === undefined ? null : Number(operation.totalUnits),
      pauseRequestedAt: iso(operation.pauseRequestedAt),
      cancelRequestedAt: iso(operation.cancelRequestedAt),
      autoRetries: operation.autoRetries ?? 0,
      error: operation.error,
      createdAt: asDateTimeString(operation.createdAt as unknown as Date),
      updatedAt: asDateTimeString(operation.updatedAt as unknown as Date),
      finishedAt: iso(operation.finishedAt),
    };
  }

  private mapActivity(operation: MediaOperation): MediaHealthActivityResponse | null {
    const action = mediaHealthActivityAction(operation.kind as MediaOperationKind, operation.snapshot);
    if (!action) {
      return null;
    }
    return {
      id: operation.id,
      action: action as MediaHealthActivityResponse['action'],
      status: operation.status as MediaOperationStatus,
      items: Number(operation.totalUnits ?? 0),
      createdAt: asDateTimeString(operation.createdAt as unknown as Date),
      finishedAt: operation.finishedAt ? asDateTimeString(operation.finishedAt as unknown as Date) : null,
    };
  }

  /**
   * `resumeFrom`: where a stopped full scan got to (library setup's Retry). The new scan carries on from its cursor
   * and counts instead of reading every original again.
   */
  async startMissingScan(
    auth: AuthDto,
    dto?: MediaHealthScanDto,
    resumeFrom?: MediaHealthScanResult,
  ): Promise<MediaHealthScanResponseDto> {
    const { missingRunId, operationId } = await this.startDurableScan(auth, dto, resumeFrom);
    return { runId: missingRunId, operationId };
  }

  async startCorruptScan(auth: AuthDto, dto?: MediaHealthScanDto): Promise<MediaHealthScanResponseDto> {
    const { corruptRunId, operationId } = await this.startDurableScan(auth, dto);
    return { runId: corruptRunId, operationId };
  }

  /**
   * Search chosen locations for exact copies of these originals (FL-69), as a durable job.
   *
   * The search runs in bounded steps and records where the directory walk has got to after every
   * one, so it can be paused, survives a restart and is retried once by itself. Recovery locations
   * are an administrator's; so are other accounts' findings. Nothing is changed but the candidate
   * list: relinking or recovering is a separate, reviewed step.
   */
  async locateMissing(
    auth: AuthDto,
    dto: MediaHealthLocateDto,
    lookIn?: MediaHealthLocateSnapshot['lookIn'],
  ): Promise<MediaHealthScanResponseDto> {
    const findings = await this.findingsFor(auth, dto.ids);
    const eligible = findings.filter(
      (finding) =>
        finding.category === MediaHealthCategory.Missing ||
        (finding.category === MediaHealthCategory.Corrupt && finding.status === MediaHealthStatus.CorruptConfirmed),
    );
    if (eligible.length === 0) {
      throw new BadRequestException('Choose missing originals or confirmed damage to search for');
    }
    // Library care → "Suggest recoverable RAW sources": off, RAW originals are not searched for.
    const { rawRecovery } = await this.careSettings();
    const searchable = rawRecovery
      ? eligible
      : eligible.filter((finding) => !mimeTypes.isRaw(finding.originalFileName));
    if (searchable.length === 0) {
      throw new BadRequestException('Searching for RAW sources is turned off in Library care settings');
    }

    const rootIds = dto.rootIds ? [...new Set(dto.rootIds)] : null;
    if (rootIds) {
      const allowed = new Set((await this.getRoots(auth)).roots.map(({ id }) => id));
      if (rootIds.some((id) => !allowed.has(id))) {
        throw new ForbiddenException('One of the chosen locations is not available to you');
      }
    }

    const owners = await this.mediaHealthRepository.getAssets(
      searchable.map(({ assetId }) => assetId),
      auth.user.isAdmin ? undefined : auth.user.id,
      this.privacyFor(auth),
    );
    const anyOwner = owners.some(({ ownerId }) => ownerId !== auth.user.id);

    // A search of damaged media is recorded on the damaged-media runs, a search of missing on missing.
    const category = searchable.every(({ category }) => category === MediaHealthCategory.Corrupt)
      ? MediaHealthCategory.Corrupt
      : MediaHealthCategory.Missing;
    return this.mediaHealthRepository.withLibraryCareLock(auth.user.id, async () => {
      await this.requireNoActiveJob(auth.user.id);
      const run = await this.mediaHealthRepository.createRun(category, auth.user.id);
      const snapshot: MediaHealthOperationSnapshot = {
        mode: 'locate',
        userId: auth.user.id,
        runId: run.id,
        findingIds: searchable.map(({ id }) => id),
        rootIds,
        anyOwner,
        ...(lookIn && { lookIn }),
      };
      try {
        const operation = await this.createHealthOperation(auth.user.id, snapshot, searchable.length);
        return { runId: run.id, operationId: operation.id };
      } catch (error) {
        await this.mediaHealthRepository.finishRun(run.id, { status: 'failed', error: getErrorMessage(error) });
        throw error;
      }
    });
  }

  async dismiss(auth: AuthDto, dto: MediaHealthBulkActionDto): Promise<void> {
    const findings = await this.findingsFor(auth, dto.ids);
    // The owner filter is already in `findingsFor`; an administrator's dismissal is not repeated per owner.
    await this.mediaHealthRepository.markDismissed(
      findings.map(({ id }) => id),
      auth.user.isAdmin ? undefined : auth.user.id,
    );
  }

  /**
   * Undo (FL-69, UT-2; UtilitiesManager.jsx:295-320): put findings back in review.
   *
   * A dismissal is undone to the status the finding had, which the dismissal recorded. Damage moved
   * to the trash is reopened as confirmed damage only once its item is back out of the trash (the
   * page restores it first) and no trash job still holds it. Nothing else is reopened: a relink or a
   * recovery changed the original, and undoing that is a new, reviewed repair, not a status change.
   */
  async reopen(auth: AuthDto, dto: MediaHealthBulkActionDto): Promise<MediaHealthBulkResponseDto> {
    const findings = await this.findingsFor(auth, dto.ids);
    const findingById = new Map(findings.map((finding) => [finding.id, finding]));
    const [held, assets] = await Promise.all([
      this.mediaHealthRepository.getActiveTrashFindingIds(),
      this.mediaHealthRepository.getAssets(
        findings.map(({ assetId }) => assetId),
        auth.user.isAdmin ? undefined : auth.user.id,
        this.privacyFor(auth),
      ),
    ]);
    const heldIds = new Set(held);
    const assetById = new Map(assets.map((asset) => [asset.id, asset]));

    const results: MediaHealthBulkResponseDto['results'] = [];
    for (const id of new Set(dto.ids)) {
      const finding = findingById.get(id);
      if (!finding) {
        results.push({ id, success: false, error: 'Finding is not available' });
        continue;
      }

      let to: MediaHealthStatus | undefined;
      let error = 'Only a dismissed finding, or damage restored from the trash, can be reopened';
      if (finding.status === MediaHealthStatus.Dismissed) {
        to = reopenedStatus((finding.resolution as Record<string, unknown> | null)?.dismissedFrom);
        error = 'This finding was dismissed before it could be undone; scan again to review it';
      } else if (
        finding.category === MediaHealthCategory.Corrupt &&
        (finding.status === MediaHealthStatus.Trashed || finding.status === MediaHealthStatus.TrashQueued)
      ) {
        const asset = assetById.get(finding.assetId);
        if (asset && !asset.deletedAt && !heldIds.has(finding.id)) {
          to = MediaHealthStatus.CorruptConfirmed;
        }
        error = 'Restore the item from the trash first';
      }

      if (!to) {
        results.push({ id, success: false, status: finding.status, error });
        continue;
      }
      const reopened = await this.mediaHealthRepository.reopenFinding(finding.id, finding.status, to);
      results.push(
        reopened
          ? { id, success: true, status: to }
          : { id, success: false, status: finding.status, error: 'The finding changed; refresh and try again' },
      );
    }
    return { results };
  }

  /**
   * Relink missing originals to their verified exact copy (FL-69), as a durable bulk job.
   *
   * Each finding must have one verified copy, or the one the reviewer chose among several. A copy in
   * library storage or the asset's own external library is linked where it is; a copy in a recovery
   * location is first published into library storage, never linked in place. The job re-reads and
   * re-verifies every file at the moment of change, retries a transient failure once, and appears in
   * Activity. Findings refused here are reported and not queued.
   */
  async relinkMissing(auth: AuthDto, dto: MediaHealthBulkActionDto): Promise<MediaHealthBulkResponseDto> {
    const findings = await this.findingsFor(auth, dto.ids);
    const findingById = new Map(findings.map((finding) => [finding.id, finding]));
    const candidates = this.groupCandidates(
      await this.mediaHealthRepository.getCandidatesByHealthIds(findings.map(({ id }) => id)),
    );

    const results: MediaHealthBulkResponseDto['results'] = [];
    const entries: BulkMediaHealthEntry[] = [];
    for (const id of new Set(dto.ids)) {
      const finding = findingById.get(id);
      if (!finding || finding.category !== MediaHealthCategory.Missing) {
        results.push({ id, success: false, error: 'Finding is not available' });
        continue;
      }
      const candidate = this.relinkCandidate(finding, candidates.get(finding.id) ?? [], auth);
      if (!candidate) {
        results.push({
          id,
          success: false,
          status: finding.status,
          error: 'Finding does not have exactly one validated candidate',
        });
        continue;
      }
      entries.push({ assetId: finding.assetId, findingId: finding.id, candidateId: candidate.id });
      results.push({ id, success: true, status: finding.status });
    }

    const operationId = await this.submitBulk(auth, MediaOperationBulkAction.RelinkMissingMedia, entries);
    return { results, operationId };
  }

  /**
   * Replace confirmed damage with a verified copy (FL-69), as a durable bulk job.
   *
   * Only `corrupt_confirmed` findings qualify: unsupported RAW and suspected damage are kept apart
   * and never replaced. The copy must match the original's recorded checksum exactly and decode;
   * it is published into library storage next to nothing it could overwrite, and the damaged file is
   * kept where it is, recorded on the finding. The reviewer confirms all of that explicitly.
   */
  async recoverDamaged(auth: AuthDto, dto: MediaHealthRecoverDto): Promise<MediaHealthBulkResponseDto> {
    if (!dto.confirmed) {
      throw new BadRequestException('Confirm the verified replacement and retention of the previous source');
    }

    const findings = await this.findingsFor(
      auth,
      dto.choices.map(({ findingId }) => findingId),
    );
    const findingById = new Map(findings.map((finding) => [finding.id, finding]));
    const candidates = this.groupCandidates(
      await this.mediaHealthRepository.getCandidatesByHealthIds(findings.map(({ id }) => id)),
    );

    const results: MediaHealthBulkResponseDto['results'] = [];
    const entries: BulkMediaHealthEntry[] = [];
    const seen = new Set<string>();
    for (const choice of dto.choices) {
      if (seen.has(choice.findingId)) {
        continue;
      }
      seen.add(choice.findingId);
      const finding = findingById.get(choice.findingId);
      if (
        !finding ||
        finding.category !== MediaHealthCategory.Corrupt ||
        finding.status !== MediaHealthStatus.CorruptConfirmed
      ) {
        results.push({ id: choice.findingId, success: false, error: 'Only confirmed damage can be replaced' });
        continue;
      }
      const candidate = (candidates.get(finding.id) ?? []).find(({ id }) => id === choice.candidateId);
      const evidence = (candidate?.evidence ?? {}) as Record<string, unknown>;
      if (!candidate || candidate.status !== MediaHealthStatus.Found || evidence.decodeValid !== true) {
        results.push({
          id: finding.id,
          success: false,
          status: finding.status,
          error: 'Replacement requires an exact checksum and successful decode validation',
        });
        continue;
      }
      const kind = this.candidateRootKind(candidate);
      if (kind === 'library' || (kind === 'recovery' && !auth.user.isAdmin)) {
        results.push({ id: finding.id, success: false, status: finding.status, error: 'Location not available' });
        continue;
      }
      // The reviewer's choice is recorded on the finding: with several exact copies, the recovery
      // commits only the one that was reviewed.
      if (!(await this.mediaHealthRepository.setChosenCandidate(finding.id, candidate.id))) {
        results.push({ id: finding.id, success: false, status: finding.status, error: 'Candidate changed' });
        continue;
      }
      entries.push({ assetId: finding.assetId, findingId: finding.id, candidateId: candidate.id });
      results.push({ id: finding.id, success: true, status: finding.status });
    }

    const operationId = await this.submitBulk(auth, MediaOperationBulkAction.RecoverDamagedMedia, entries);
    return { results, operationId };
  }

  /**
   * Repair a damaged JPEG and show the result, changing nothing. The repair is deterministic, so the
   * reviewer approves it by its checksum and `repair` makes exactly that file the original.
   */
  async previewRepair(auth: AuthDto, dto: MediaHealthRepairPreviewDto): Promise<MediaHealthRepairPreviewResponseDto> {
    const findingId = dto.findingId ?? (await this.damageFindingFor(auth, dto.assetId!));
    const { finding, asset } = await this.repairTarget(auth, findingId);
    return this.withRepair(asset, async ({ output, preview, method, width, height, metadataKept }) => {
      const digests = await this.cryptoRepository.hashFileDigests(output);
      const bytes = await this.storageRepository.readFile(preview);
      return {
        findingId: finding.id,
        method,
        width,
        height,
        sizeInBytes: digests.sizeInBytes,
        checksum: digests.sha1.toString('hex'),
        preview: `data:image/jpeg;base64,${bytes.toString('base64')}`,
        metadataKept,
      };
    });
  }

  /**
   * Replace a damaged JPEG with the repair its reviewer saw. The repair runs again from the damaged
   * file and must give the same checksum; it is published into the hidden Library Care folder, the
   * asset points at it, and the damaged file is kept there too (as a recovery keeps it).
   */
  async repair(auth: AuthDto, dto: MediaHealthRepairDto): Promise<MediaHealthRepairResponseDto> {
    const { finding, asset } = await this.repairTarget(auth, dto.findingId);
    const { method, after } = await this.withRepair(asset, async (repaired) => {
      const { output, method } = repaired;
      const digests = await this.cryptoRepository.hashFileDigests(output);
      if (digests.sha1.toString('hex') !== dto.checksum) {
        throw new ConflictException('The repair changed since it was reviewed; preview it again');
      }
      let published: { committed: boolean; destination: string };
      try {
        // FL-1337: the reviewed repair records the same history and state as the automatic one
        published = await this.publishRepair(
          asset,
          finding,
          { output, digests },
          {
            provenance: { recoveredBy: auth.user.id, repairMethod: method, recoveredAt: new Date().toISOString() },
            ...this.repairRecord(repaired, auth.user.name),
          },
        );
      } catch (error) {
        if (isAssetChecksumConstraint(error)) {
          throw new ConflictException('This library already has a photo identical to the repaired one');
        }
        throw error;
      }
      if (!published.committed) {
        // left unreferenced in the hidden folder; the same repair reuses it
        throw new ConflictException('The photo changed while it was being repaired');
      }
      return { method, after: { originalPath: published.destination, checksum: digests.sha256.toString('hex') } };
    });
    await this.retainDamagedOriginal(finding.id, this.keptDamaged(after));
    await this.queueRelinkJobs(asset.id);
    return { findingId: finding.id, assetId: asset.id, method };
  }

  /**
   * How a repair leaves its finding and the history it adds (FL-1337), the same for the reviewed repair
   * (with who did it) and the automatic one: `repaired` with how much was saved, and `fixState` `repaired`
   * or `part-saved`. A person's `autoRepairDeclined` is left as it is.
   */
  private repairRecord(
    { method, percentSaved, metadataKept }: Pick<RepairOutcome, 'method' | 'percentSaved' | 'metadataKept'>,
    by?: string,
  ): { fixState: 'repaired' | 'part-saved'; evidence: Record<string, unknown>; steps: FindingStep[] } {
    const result = repairResult({ method, percentSaved });
    const fixState = result.partSaved ? 'part-saved' : 'repaired';
    return {
      fixState,
      evidence: { fixState, partSaved: result.partSaved, repairEngine: REPAIR_ENGINE },
      steps: [
        {
          step: 'repaired',
          outcome: 'ok',
          facts: {
            method,
            ...(result.percentSaved !== undefined && { percentSaved: result.percentSaved }),
            metadataLost: !metadataKept,
            ...(by && { by }),
          },
        },
      ],
    };
  }

  /** The step for a repair's damaged file once it is in its kept place, with what Undo needs (FL-1337). */
  private keptDamaged(after: { originalPath: string; checksum: string }) {
    return (retainedPath: string): FindingStep => ({
      step: 'kept-damaged',
      outcome: 'info',
      undo: { kind: 'repair', previousPath: retainedPath, ...after },
    });
  }

  /**
   * Make a repaired JPEG the asset's original (FL-1273), for the reviewed repair and (FL-1337) the
   * automatic one alike. It is published into the hidden Library Care folder under a name fixed by the
   * asset, the finding and the repair's checksum, so the same repair reuses its own copy, and never over
   * anything; the damaged file is kept as `retainedPath`. `committed` is false when the asset or finding
   * changed meanwhile, and the copy is left unreferenced. A checksum-constraint error is the caller's.
   */
  private async publishRepair(
    asset: MediaHealthAsset,
    finding: Pick<MediaHealthFinding, 'id'>,
    { output, digests }: { output: string; digests: FileDigests },
    record: Pick<ReplaceRepairedOriginal, 'provenance' | 'evidence' | 'steps'>,
  ): Promise<{ committed: boolean; destination: string }> {
    const destination = this.libraryCarePath(
      asset,
      `${asset.id}-${finding.id}-${digests.sha1.toString('hex').slice(0, 8)}.jpg`,
    );
    if (!(await this.canReach(destination))) {
      // F2: never into the empty mount point of the Upload drive, which would hide the repair once it is back
      throw new ServiceUnavailableException(COPIES_DRIVE_AWAY);
    }
    await publishVerifiedCopy({
      source: output,
      destination,
      expected: digests,
      hash: (filePath) => this.cryptoRepository.hashFileDigests(filePath),
    });
    const stat = await this.storageRepository.stat(destination);
    const committed = await this.mediaHealthRepository.replaceRepairedOriginal({
      assetId: asset.id,
      ownerId: asset.ownerId,
      healthId: finding.id,
      expectedUpdateId: asset.updateId,
      expectedChecksumAlgorithm: asset.checksumAlgorithm,
      expectedOriginalPath: asset.originalPath,
      expectedChecksum: asset.checksum,
      originalPath: destination,
      originalFileName: asset.originalFileName,
      ...digests,
      fileModifiedAt: stat.mtime,
      ...record,
      verifyCandidate: await this.verifiedBeforeLocks(destination),
    });
    return { committed, destination };
  }

  /**
   * FL-2202: reads the whole file now, before the relink's transaction locks the photo and its owner's account, and
   * answers under those locks from the file's identity alone: nothing when it is not the same, unchanged file.
   */
  private async verifiedBeforeLocks(file: string) {
    const identity = async () => {
      const { dev, ino, size, mtimeMs, ctimeMs } = await this.storageRepository.stat(file);
      return [dev, ino, size, mtimeMs, ctimeMs].join(':');
    };
    const before = await identity().catch((): undefined => {});
    const digests = await this.cryptoRepository.hashFileDigests(file).catch((): undefined => {});
    return async () => (before && before === (await identity().catch((): undefined => {})) ? digests : undefined);
  }

  /**
   * The photo viewer's way in: check the photo now and record what is wrong with it, so a photo that
   * only failed when its thumbnail was made can be repaired without waiting for a scan.
   */
  private async damageFindingFor(auth: AuthDto, assetId: string): Promise<string> {
    const [asset] = await this.mediaHealthRepository.getAssets([assetId]);
    if (!asset || asset.deletedAt) {
      throw new BadRequestException('The photo is gone or in the trash');
    }
    this.requireRepairable(auth, asset);
    if (await this.isEncryptedOriginal(asset)) {
      throw new BadRequestException('The original is encrypted in Locked');
    }
    const result = await this.validateAssetIntegrity(asset);
    if (result && 'busy' in result) {
      throw new BadRequestException("Frameleaf couldn't check this photo just now. Try again in a few minutes.");
    }
    if (result?.status === MediaHealthStatus.Missing) {
      throw new BadRequestException('The original file is missing');
    }
    if (result?.status !== MediaHealthStatus.CorruptConfirmed && result?.status !== MediaHealthStatus.CorruptSuspect) {
      throw nothingToRepair();
    }
    const cause = await this.causeOf(asset, this.decoderMessage(result), await this.matchesStoredChecksum(asset));
    const finding = await this.ensureFinding(asset, MediaHealthCategory.Corrupt, checkedStep(cause), result);
    if (!finding) {
      throw new ConflictException('The photo changed while it was being checked; try again');
    }
    return finding.id;
  }

  /**
   * Record what is wrong with the asset now as its finding of this category, with the step that found
   * it (FL-1337): the auth-free core of the photo viewer's way in, and how the fix job records a problem
   * nothing recorded yet. The step starts a history only when no open finding of this category exists,
   * so asking again adds nothing twice. Undefined when the asset changed meanwhile.
   */
  private async ensureFinding(
    asset: MediaHealthAsset,
    category: MediaHealthCategory,
    first: FindingStep | undefined,
    verdict: Pick<CandidateValidation, 'status' | 'evidence' | 'resolution'>,
  ): Promise<MediaHealthFinding | undefined> {
    const known = (await this.mediaHealthRepository.getFindingsForAsset(asset.id)).some(
      (finding) => finding.category === category && isOpenFinding(finding),
    );
    return this.mediaHealthRepository.upsertFinding({
      runId: null,
      assetId: asset.id,
      expectedUpdateId: asset.updateId,
      category,
      status: verdict.status,
      severity:
        verdict.status === MediaHealthStatus.CorruptConfirmed || verdict.status === MediaHealthStatus.Missing
          ? MediaHealthSeverity.Critical
          : verdict.status === MediaHealthStatus.UnsupportedRaw
            ? MediaHealthSeverity.Info
            : MediaHealthSeverity.Warning,
      originalPath: asset.originalPath,
      originalFileName: asset.originalFileName,
      evidence: verdict.evidence,
      resolution: verdict.resolution,
      checkedAt: new Date(),
      dismissedAt: null,
      resolvedAt: null,
      steps: known || !first ? [] : [first],
    });
  }

  /** Who may repair which photo; the same rules for a finding and for the photo viewer. */
  private requireRepairable(auth: AuthDto, asset: MediaHealthAsset) {
    // Only the owner: a repair is approved by looking at it, and Library Care never shows anyone
    // another account's pictures. Even a lossless repair may have picked a different picture joined
    // to the file, so an administrator cannot approve one unseen.
    if (asset.ownerId !== auth.user.id) {
      throw new ForbiddenException('Only the photo’s owner can repair it');
    }
    if (!JPEG_REPAIR_EXTENSIONS.has(path.extname(asset.originalFileName).toLowerCase())) {
      throw new BadRequestException('Only JPEG photos can be repaired');
    }
    if (asset.isExternal) {
      throw new BadRequestException('Photos in an external library are repaired in their own folder');
    }
  }

  /** The damaged JPEG a repair may touch, held to the rules a recovery is held to. */
  private async repairTarget(auth: AuthDto, findingId: string) {
    const [finding] = await this.findingsFor(auth, [findingId]);
    if (
      !finding ||
      finding.category !== MediaHealthCategory.Corrupt ||
      (finding.status !== MediaHealthStatus.CorruptConfirmed && finding.status !== MediaHealthStatus.CorruptSuspect)
    ) {
      throw new BadRequestException('Only damaged media can be repaired');
    }
    const [asset] = await this.mediaHealthRepository.getAssets([finding.assetId]);
    if (!asset || asset.deletedAt) {
      throw new BadRequestException('The photo is gone or in the trash');
    }
    this.requireRepairable(auth, asset);
    if (await this.isEncryptedOriginal(asset)) {
      throw new BadRequestException('The original is encrypted in Locked');
    }
    return { finding, asset };
  }

  /**
   * Run the repair in the image worker into a temporary folder, removed afterwards. A repair that lost
   * the photo's details gets them back from the original where ExifTool can read them, so the date,
   * camera and place survive the metadata extraction that follows a replacement.
   */
  private async withRepair<T>(
    asset: MediaHealthAsset,
    use: (result: RepairOutcome & { output: string; preview: string }) => Promise<T>,
  ): Promise<T> {
    const folder = await this.storageRepository.mkdtemp('frameleaf-repair-');
    try {
      const output = path.join(folder, 'repaired.jpg');
      const preview = path.join(folder, 'preview.jpg');
      const metadataSource = path.join(folder, 'header.jpg');
      let result: JpegRepairResult;
      try {
        result = await this.mediaRepository.repairJpeg(asset.originalPath, output, preview, metadataSource);
      } catch (error) {
        this.logger.warn(`JPEG repair of ${asset.id} failed: ${getErrorMessage(error)}`);
        if (!(error instanceof SharpOperationError)) {
          // the image worker crashed, stalled or ran out of room: not a verdict on the photo (FL-1337)
          throw new ServiceUnavailableException(
            "Frameleaf couldn't repair this photo just now. Try again in a few minutes.",
          );
        }
        throw new BadRequestException('This photo could not be repaired');
      }
      // the file already decodes as it is: replacing it would only accept a changed file as the original
      const [repaired, original] = await Promise.all([
        this.cryptoRepository.hashFileDigests(output),
        this.cryptoRepository.hashFileDigests(asset.originalPath),
      ]);
      if (repaired.sha1.equals(original.sha1)) {
        // not `nothing_to_repair`: the check did find something, such as a file other than the one recorded
        throw new BadRequestException('This photo already opens as it is, so a repair would change nothing');
      }
      const { metadataLost, ...outcome } = result;
      let metadataKept = true;
      if (metadataLost.length > 0) {
        const source = (await this.storageRepository.checkFileExists(metadataSource))
          ? metadataSource
          : asset.originalPath;
        for (const group of metadataLost) {
          metadataKept = (await this.mediaRepository.copyTagGroup(group, source, output)) && metadataKept;
        }
      }
      return await use({ ...outcome, metadataKept, output, preview });
    } finally {
      await this.storageRepository.unlinkDir(folder, { recursive: true, force: true });
    }
  }

  /**
   * FL-1337: check one damaged or missing file and fix what can be fixed without a person (design §3),
   * writing each step of its history as it goes. A failed preview, a file check, an import and a
   * person's Try again ask for it; one runs per photo at a time (`fix-<id>`).
   *
   * Safe to repeat: every write checks that the asset and its finding are still what was read, and a
   * file that is busy, on an unplugged drive or waiting on Cloud Backup puts the fix back with a delay
   * instead of guessing. Nothing is deleted: a repaired, relinked or restored photo keeps its previous
   * file, and the step that changed it records what Undo needs.
   *
   * A feed leaves a problem a fix already settled as it is (see `isSettledFeed`). The search by contents
   * is the owner's shared one (`MediaHealthLocateMissing` with `pending`), never one walk per photo: it
   * feeds the fix again, with `searched`, once its walk is complete.
   */
  @OnJob({ name: JobName.MediaHealthFixAsset, queue: QueueName.MediaHealth })
  async handleFixAsset(job: FixJob): Promise<JobStatus> {
    const [asset] = await this.mediaHealthRepository.getAssets([job.id]);
    if (!asset || asset.deletedAt) {
      return JobStatus.Skipped;
    }
    if (await this.jobRepository.isOtherFixRunning(asset.id)) {
      // one fix per photo at a time: a Try again (or a fix carrying on) waits for the one running to settle
      return this.putFixBack(job, { delay: FIX_RUNNING_WAIT_MS });
    }
    const open = (await this.mediaHealthRepository.getFindingsForAsset(asset.id)).filter((finding) =>
      isOpenFinding(finding),
    );
    if (isReplacedTry(job, open)) {
      // FL-1362: a newer Try again replaced this person's fix, wherever it was waiting (for a drive, a busy file)
      return JobStatus.Skipped;
    }
    if (!(await this.canReach(asset.originalPath))) {
      // Review Focus 1: on an unplugged drive every file looks lost. Wait for it, recording nothing.
      // FL-2458: the nightly look for a known copy asks again the next night by itself
      return job.from === 'found' ? JobStatus.Skipped : this.waitForDrive(job, asset);
    }
    if (job.redoRepair) {
      return this.redoOldRepair(job, asset);
    }
    const exists = await this.storageRepository.checkFileExists(asset.originalPath, constants.R_OK);
    const category = exists ? MediaHealthCategory.Corrupt : MediaHealthCategory.Missing;
    if (
      await this.isSettledFeed(
        job,
        open.find((finding) => finding.category === category),
      )
    ) {
      return JobStatus.Skipped;
    }
    // from here the fix has begun: a Keep or a Try again after this settles it when it carries on
    const started: FixJob = { ...job, startedAt: job.startedAt ?? new Date().toISOString() };
    const settings = await this.careSettings();
    return exists ? this.fixDamaged(started, asset, open, settings) : this.fixMissing(started, asset, open, settings);
  }

  /**
   * A repair an older engine made (`isOldRepair`) is undone, so the photo is the kept damaged file again, and
   * that file is treated afresh: it may open whole now, or be repaired again by the current engine. Only where
   * automatic repair would repair it again; otherwise, and when the Undo refuses (the photo changed since, it
   * is in Locked, the kept file is gone), the old repair stays as it is and is asked about again at the next start.
   * When another photo already is the kept file, it stays for good (`redoLeft`).
   */
  private async redoOldRepair(job: FixJob, asset: MediaHealthAsset): Promise<JobStatus> {
    const settings = await this.careSettings();
    const findings = await this.mediaHealthRepository.getFindingsForAsset(asset.id);
    const finding = findings.find((item) => isOldRepair(item));
    const declined = (finding?.evidence as Record<string, unknown> | undefined)?.autoRepairDeclined === true;
    // this job undid it and stopped before the fix (the server went down): carry on with the fix, never a second undo
    const undone = findings.some(
      (item) => isOpenFinding(item) && (item.evidence as Record<string, unknown> | null)?.redoRepair === true,
    );
    if (!undone) {
      if (!finding || !settings.autoRepair || declined) {
        return JobStatus.Skipped;
      }
      try {
        await this.undoFix(finding, asset.ownerId, { redo: true });
      } catch (error) {
        this.logger.log(`Library care left the old repair of ${asset.id} as it is: ${getErrorMessage(error)}`);
        return JobStatus.Skipped;
      }
    }
    const [kept] = await this.mediaHealthRepository.getAssets([asset.id]);
    if (!kept || kept.deletedAt) {
      return JobStatus.Skipped;
    }
    const open = (await this.mediaHealthRepository.getFindingsForAsset(kept.id)).filter((item) => isOpenFinding(item));
    // carried on as a fix that has begun: the Undo's own state is not a settled problem to leave alone
    const started: FixJob = { ...job, redoRepair: undefined, startedAt: new Date().toISOString() };
    return this.fixDamaged(started, kept, open, settings);
  }

  /**
   * A feed the fix leaves alone (FL-1337): a check, preview or import asking about a problem a fix already
   * settled (apart from "couldn't check", which may be tried again), or the shared search's feed for a
   * finding already decided. A person's Try again always runs. A fix carrying on (after it began, a busy
   * retry or a later stage) is left alone once the owner chose Keep as it is or undid a fix (FL-2458), or someone
   * chose Try again, after it began: the later choice wins, and Try again starts a fix of its own. A fix that only waited
   * for a drive has done nothing yet, so it is still the feed that asked (F1): a problem settled meanwhile,
   * or a person's Keep, is left as it is. A copy that turned up of a missing photo (`found`, FL-2458) reopens a
   * settled problem too, but not one a person chose to keep as it is or whose repair they undid.
   */
  private async isSettledFeed(job: FixJob, finding?: MediaHealthFinding): Promise<boolean> {
    const evidence = (finding?.evidence ?? {}) as Record<string, unknown>;
    if (job.startedAt || job.stage || (job.attempt ?? 0) > 0) {
      // a fix from before these times were kept began before every choice it can see
      const began = job.startedAt ? Date.parse(job.startedAt) : -Infinity;
      if ([evidence.keptAt, evidence.retriedAt].some((at) => typeof at === 'string' && Date.parse(at) > began)) {
        return true;
      }
      // the history is asked for an Undo: a check that finds the problem again writes the finding anew
      const steps = finding ? await this.mediaHealthRepository.listSteps(finding.id) : [];
      return steps.some((step) => isUndoneByPerson(step) && new Date(step.at).getTime() > began);
    }
    if (job.searched) {
      return !evidence.searchPending;
    }
    if (job.from === 'found' && finding?.category === MediaHealthCategory.Missing) {
      return evidence.fixState === ('left-as-is' satisfies FixState) || evidence.autoRepairDeclined === true;
    }
    return job.from !== 'person' && typeof evidence.fixState === 'string' && evidence.fixState !== 'couldnt-check';
  }

  /** The file is there: find out what is wrong with it, then find its original, repair it or say so. */
  private async fixDamaged(
    job: FixJob,
    asset: MediaHealthAsset,
    open: MediaHealthFinding[],
    settings: Awaited<ReturnType<MediaHealthService['careSettings']>>,
  ): Promise<JobStatus> {
    if (await this.isEncryptedOriginal(asset)) {
      // FL-721: a sealed original is ciphertext; nothing here can call it damaged or repair it
      return JobStatus.Skipped;
    }
    // Whoever asked, the file itself is looked at now (F1): a preview's or a check's words are no verdict. A
    // preview can fail for reasons that are not the photo's, and a drive that was away is back.
    const result = await this.validateReadableAssetIntegrity(asset, { verifyChecksum: false });
    const verdict = result ? ('busy' in result ? result.candidate : result) : undefined;
    // gone between the two looks: as busy, the next try sees it missing
    const busy = !!result && ('busy' in result || result.status === MediaHealthStatus.Missing);
    // the decoder opened it: whatever is wrong is not in the picture
    const decoded = !busy && !verdict;
    // the words of whatever asked only say more about a file that will not open now
    const message = verdict ? (job.message ?? this.decoderMessage(verdict)) : '';
    const matches = busy ? null : await this.matchesStoredChecksum(asset);
    if (decoded) {
      await this.remakeLostPreviews(job, asset);
    }
    if (decoded && matches !== false) {
      // it opens, and it is the file Frameleaf stored: nothing is wrong with it now
      if (matches) {
        // FL-2458: or the nightly file check would hand the photo over, to be read, again every night
        await this.mediaHealthRepository.clearChangedReport(asset.id, asset.originalPath);
      }
      return this.settleHealthy(open);
    }

    const attempt = job.attempt ?? 0;
    let finding = open.find(({ category }) => category === MediaHealthCategory.Corrupt);
    const declined = (finding?.evidence as Record<string, unknown> | undefined)?.autoRepairDeclined === true;
    const next = (current: FileCause) =>
      nextFixAction({
        cause: current,
        attempt,
        autoRepair: settings.autoRepair,
        declined,
        repairableType: isJpegFileName(asset.originalFileName),
        writable: !asset.isExternal,
      });
    let cause: FileCause = busy ? 'busy' : decoded ? 'changed' : await this.causeOf(asset, message, matches, verdict);
    let action = next(cause);
    if (action === 'retry-later') {
      // busy is never a verdict: no finding and no step until it has had its three tries
      return this.retryBusy(job, attempt);
    }
    if (cause === 'busy' && !finding) {
      // three tries and it never opened or failed: busy never becomes damage, so nothing is recorded
      return JobStatus.Skipped;
    }

    // What was wrong starts the history once. A file check already wrote it for its own finding; a
    // preview's failure is news even then, but not again when this fix carries on. A changed file that
    // still opens has nothing to say here: it did open.
    const opening: FindingStep | undefined =
      cause === 'not-supported'
        ? {
            step: 'unsupported',
            outcome: 'info',
            facts: { extension: path.extname(asset.originalFileName).toLowerCase() },
          }
        : decoded
          ? undefined
          : { step: 'wont-open', outcome: 'failed', facts: { cause } };
    let lead: FindingStep[] = [];
    if (finding) {
      if (opening && (cause === 'not-supported' || (job.from === 'preview' && !job.stage && !job.searched))) {
        lead = [opening];
      }
    } else {
      finding = await this.ensureFinding(
        asset,
        MediaHealthCategory.Corrupt,
        opening,
        this.damageVerdict(cause, verdict, decoded),
      );
      if (!finding) {
        // the photo changed while it was checked: look again a little later, as for a busy file
        return attempt < BUSY_RETRY_DELAYS_MS.length ? this.retryBusy(job, attempt) : JobStatus.Skipped;
      }
    }

    if (action === 'find-original') {
      if (finding.status !== MediaHealthStatus.CorruptConfirmed) {
        // it is proven changed: the search for a verified replacement only looks for confirmed damage
        const evidence = { ...(finding.evidence as Record<string, unknown> | null) };
        if (evidence.fixState === 'couldnt-check') {
          delete evidence.fixState; // it has been checked now
        }
        finding =
          (await this.mediaHealthRepository.upsertFinding({
            ...finding,
            evidence,
            expectedUpdateId: asset.updateId,
            status: MediaHealthStatus.CorruptConfirmed,
            severity: MediaHealthSeverity.Critical,
          })) ?? finding;
      }
      if ((await this.findOriginal(job, asset, finding, lead)) === 'done') {
        return JobStatus.Success;
      }
      lead = [];
      if (decoded) {
        // no stored original anywhere, and the picture opens: nothing to repair, so the person decides
        await this.settle(finding, 'cant-repair', [checkedStep('changed')]);
        return JobStatus.Success;
      }
      // no stored original anywhere: the file is all there is, so treat it for what is wrong with it
      cause = await this.causeOf(asset, message, null, verdict);
      action = next(cause);
    }

    // From here every try again goes straight to the treatment: what came before is recorded.
    const tryAgain = async () => {
      await this.mediaHealthRepository.appendSteps(this.stepsOf(finding, lead));
      return this.retryBusy(job, attempt, { stage: 'treat' });
    };
    switch (action) {
      case 'retry-later': {
        return tryAgain();
      }
      case 'leave-as-is': {
        await this.settle(finding, 'left-as-is', lead);
        return JobStatus.Success;
      }
      case 'repair': {
        const repaired = await this.repairAutomatically(finding, asset, lead);
        if (repaired === 'drive-away' && (job.waits ?? 0) < MAX_DRIVE_WAITS) {
          // F2: wait for the Upload drive like an unplugged one; what came before is recorded once
          await this.mediaHealthRepository.appendSteps(this.stepsOf(finding, lead));
          return this.waitForDrive(job, asset, { stage: 'treat' });
        }
        if (repaired === 'drive-away') {
          // a day without the drive: the person can try again once it is back
          await this.settle(finding, 'couldnt-check', [...lead, checkedStep('busy')]);
          return JobStatus.Success;
        }
        if (repaired === 'busy' && attempt < BUSY_RETRY_DELAYS_MS.length) {
          // the image worker crashed or the photo changed under the repair (Review Focus 2): try again
          return tryAgain();
        }
        if (repaired === 'busy') {
          await this.settle(finding, 'couldnt-check', [...lead, checkedStep('busy')]);
        } else if (repaired === 'not-repaired') {
          await this.settle(finding, 'cant-repair', [...lead, checkedStep(cause)]);
        }
        return JobStatus.Success;
      }
      default: {
        // Needs you: repair is off or declined, the file type has no repair, or it stayed busy
        await this.settle(finding, cause === 'busy' ? 'couldnt-check' : 'cant-repair', [...lead, checkedStep(cause)]);
        return JobStatus.Success;
      }
    }
  }

  /** The file is not on the drive: look for it by its contents, then in Cloud Backup, then ask phones. */
  private async fixMissing(
    job: FixJob,
    asset: MediaHealthAsset,
    open: MediaHealthFinding[],
    settings: Awaited<ReturnType<MediaHealthService['careSettings']>>,
  ): Promise<JobStatus> {
    let finding = open.find(({ category }) => category === MediaHealthCategory.Missing);
    if (!finding) {
      const roots = await this.ownerFolders(asset);
      finding = await this.ensureFinding(
        asset,
        MediaHealthCategory.Missing,
        { step: 'not-on-drive', outcome: 'failed', facts: folderFacts(roots, asset.originalPath) },
        {
          status: MediaHealthStatus.Missing,
          evidence: { reason: 'source_file_missing_or_unreadable' },
          resolution: { autoRelinkable: !!asset.isExternal && !!asset.libraryId },
        },
      );
      if (!finding) {
        return JobStatus.Skipped;
      }
    }
    if ((await this.findOriginal(job, asset, finding, [])) === 'done') {
      return JobStatus.Success;
    }
    // F4: phones are asked only for a photo they are shown (a checksum of its contents, not external, not Locked)
    if (!settings.askPhones || !(await this.mediaHealthRepository.isShownToPhones(asset.ownerId, asset.id))) {
      await this.settle(finding, 'missing', []);
      return JobStatus.Success;
    }
    const phones = await this.phonesToAsk(asset.ownerId);
    await (phones.length > 0
      ? this.settle(finding, 'waiting-phone', [
          { step: 'asked-phones', outcome: 'waiting', facts: { phones: phones.length } },
        ])
      : this.settle(finding, 'missing', [{ step: 'asked-phones', outcome: 'not-found' }]));
    return JobStatus.Success;
  }

  /**
   * Look for the stored original by its checksum and put back its one verified copy; otherwise ask
   * Cloud Backup for it (design §3 Missing 1-2, Damaged 2). A copy Frameleaf knows of already is used first
   * (FL-2458). The search is the owner's shared one: until it has run, this only asks for it. `done` when the
   * fix is settled, waiting for the search or put back on its queue; `none` when nothing had it, with the
   * search and the backups recorded.
   */
  private async findOriginal(
    job: FixJob,
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    lead: FindingStep[],
  ): Promise<'done' | 'none'> {
    if (job.stage === 'treat') {
      // the search and the backups were recorded before this fix tried again
      return 'none';
    }
    if (job.stage !== 'backups') {
      if (!job.searched) {
        if (
          (await this.mayPutBackKnownCopy(job, finding)) &&
          (await this.putBackKnownCopy(job, asset, finding, lead))
        ) {
          return 'done';
        }
        if (job.from === 'found') {
          // FL-2458: the copy can't be used now. The problem stays as it was: no search of the drive each night
          return 'done';
        }
        if (
          job.from !== 'person' &&
          finding.category === MediaHealthCategory.Missing &&
          // a search that is waited for already is one a person asked for since
          !(finding.evidence as Record<string, unknown> | null)?.searchPending &&
          (await this.isPutBackDeclined(asset.id))
        ) {
          // FL-2458: neither a search of the drive nor Cloud Backup overrides a person's Undo
          await this.settle(finding, 'missing', lead);
          return 'done';
        }
        await this.askForSearch(job, asset, finding, lead);
        return 'done';
      }
      const search = await this.copiesFound(finding);
      const places = { places: [asset.isExternal ? 'library' : 'managed'] };
      if (search.copies > 0) {
        if (
          job.from !== 'person' &&
          (finding.category === MediaHealthCategory.Missing
            ? await this.isPutBackDeclined(asset.id)
            : await this.isLeftByPerson(finding))
        ) {
          await this.settle(
            finding,
            finding.category === MediaHealthCategory.Missing ? 'missing' : 'cant-repair',
            lead,
          );
          return 'done';
        }
        const found: FindingStep = {
          step: 'searched-copy',
          outcome: 'ok',
          facts: {
            ...places,
            copies: search.copies,
            ...(search.verified.length === 1 &&
              folderFacts(await this.ownerFolders(asset), search.verified[0].candidatePath)),
          },
        };
        const put = await this.putBackCopy(asset, finding, search.verified, [...lead, found], job.from === 'person');
        if (put === 'wait' && (job.waits ?? 0) < MAX_DRIVE_WAITS) {
          // F2: the drive it goes to is not there; the search is done, so the next try only puts it back
          await this.waitForDrive(job, asset);
          return 'done';
        }
        if (put !== true) {
          // copies, but not one Frameleaf may pick by itself (or a day without the drive): the person chooses
          await this.settle(finding, finding.category === MediaHealthCategory.Missing ? 'missing' : 'cant-repair', [
            ...lead,
            found,
          ]);
        }
        return 'done';
      }
      await this.mediaHealthRepository.settleFinding({
        healthId: finding.id,
        evidence: { searchPending: false, searchByPerson: false },
        steps: [...lead, { step: 'searched-copy', outcome: 'not-found', facts: places }],
      });
    }

    const restore = await this.restoreLostOriginal(asset.id);
    switch (restore.outcome) {
      case 'restored': {
        await this.settleRestored(asset, finding, restore);
        return 'done';
      }
      case 'busy': {
        const waits = job.backupWaits ?? 0;
        if (waits < MAX_BACKUP_WAITS) {
          // a backup or restore is running: ask again later, without searching again
          await this.putFixBack(job, { stage: 'backups', backupWaits: waits + 1, delay: FIX_WAIT_MS });
          return 'done';
        }
        // a day of waiting: carry on without Cloud Backup, naming no backup
        this.logger.log(`Library care stopped waiting for Cloud Backup to put back ${asset.id}`);
        return this.askICloud(asset, finding);
      }
      case 'not-in-backup': {
        await this.mediaHealthRepository.appendSteps(
          this.stepsOf(finding, [{ step: 'checked-backups', outcome: 'not-found', facts: backupFacts(restore) }]),
        );
        return this.askICloud(asset, finding);
      }
      default: {
        // no Cloud Backup is set up, or this photo is never restored from it: there is no backup to name
        return this.askICloud(asset, finding);
      }
    }
  }

  /**
   * FL-1472: a photo that came from iCloud Photos is asked for there, first in its connection's next run. That run
   * starts now when the connection checks by itself and the provider asked for no back-off; otherwise it waits for
   * the next sync. The history says so, and the run's answer follows it. Whatever comes of it, the fix carries on.
   */
  private async askICloud(asset: MediaHealthAsset, finding: MediaHealthFinding): Promise<'none'> {
    let asked: Awaited<ReturnType<ICloudSyncRepository['requestRepair']>>;
    try {
      asked = await this.iCloudSyncRepository.requestRepair(asset.ownerId, asset.id);
    } catch (error) {
      this.logger.warn(`Library care could not ask iCloud Photos for ${asset.id}: ${getErrorMessage(error)}`);
      return 'none';
    }
    if (asked.length === 0) {
      return 'none';
    }
    const syncing: string[] = [];
    if (!(await this.iCloudSyncRepository.ownerUploadsPaused(asset.ownerId))) {
      for (const { connectionId, automatic, due } of asked) {
        if (!automatic || !due) {
          continue;
        }
        const queued = await this.iCloudSyncRepository.queueOperation(connectionId, asset.ownerId, {
          trigger: 'manual',
        });
        if (queued.outcome === 'created' || queued.outcome === 'existing') {
          syncing.push(connectionId);
        }
      }
    }
    // the ask is in the history before a worker is woken, so its answer always comes after it
    await this.mediaHealthRepository.appendSteps(
      this.stepsOf(finding, [{ step: 'asked-icloud', outcome: 'waiting', facts: { later: syncing.length === 0 } }]),
    );
    for (const id of syncing) {
      await this.jobRepository.queue({ name: JobName.ICloudSync, data: { id } });
    }
    return 'none';
  }

  /**
   * FL-2458: whether a copy Frameleaf knows of may be used for this problem. By itself, only while putting found
   * photos back is switched on, and never again once a person undid a fix of it or chose to keep it as it is. When a
   * person asks, a missing photo may have it; over a damaged one their Undo holds.
   */
  private async mayPutBackKnownCopy(job: FixJob, finding: MediaHealthFinding): Promise<boolean> {
    if (job.from === 'person' && finding.category === MediaHealthCategory.Missing) {
      return true;
    }
    if (job.from !== 'person' && !(await this.careSettings()).putBackFoundFiles) {
      return false;
    }
    return !(await this.isLeftByPerson(finding)) && !(await this.foundFileRepository.isPutBackUndone(finding.assetId));
  }

  /**
   * FL-2458: use a copy Frameleaf knows of already, so the drive is not searched for it: a file it read that is in no
   * library and has not changed since, or for a missing photo one in Unused files. A missing photo gets the file
   * itself; over a damaged one a copy is put by the same job as `offerGoodCopy`'s. Whether that was done or asked for.
   */
  private async putBackKnownCopy(
    job: FixJob,
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    lead: FindingStep[],
  ): Promise<boolean> {
    if (asset.isLocked || asset.isExternal || asset.libraryId || !expectedDigest(asset)) {
      return false;
    }
    const isMissing = finding.category === MediaHealthCategory.Missing;
    if (!isMissing && !wantsOriginal(finding)) {
      return false;
    }
    const byPerson = job.from === 'person';
    const files = await this.foundFileRepository.getByDigests([asset.checksum]);
    // the photo's own account's files first
    files.sort((a, b) => Number(b.ownerId === asset.ownerId) - Number(a.ownerId === asset.ownerId));
    for (const file of files) {
      const digests = await this.untrackedAsRead(file);
      if (!digests || (await this.isLockedContents(digests))) {
        continue;
      }
      if (!isMissing) {
        if (await this.opensAs(asset, file.path, digests)) {
          await this.mediaHealthRepository.appendSteps(this.stepsOf(finding, lead));
          await this.jobRepository.queue({
            name: JobName.MediaHealthPutBackUpload,
            data: { id: asset.id, path: file.path, keepSource: true },
          });
          return true;
        }
        continue;
      }
      // its size and time say it is the file that was read; only its bytes prove it. Reading them can take minutes
      if (
        (await verifyStoredCopy(this.storageRepository, this.cryptoRepository, file.path, {
          checksum: digests.sha256,
          sizeInBytes: digests.sizeInBytes,
        })) &&
        (await this.untrackedAsRead(file)) &&
        (await this.isStillMissing(asset, digests, byPerson))
      ) {
        const { id: _id, sortedAt, revision: _revision, ...known } = file;
        const steps =
          file.outcome === 'read'
            ? [{ step: 'read', at: new Date(sortedAt).toISOString(), outcome: 'ok' }]
            : file.steps;
        // together: without what its Undo goes by the photo is not put back; a newer put-back or Undo wins
        let restored = false;
        try {
          restored = await this.foundFileRepository.transaction(async (trx) => {
            const history = [...lead, putBackStep({ foundOnDrive: true })];
            if (!(await this.restoreFrom(asset, file.path, digests, history, trx, byPerson))) {
              return false;
            }
            if (!(await this.rememberPutBack(asset, { ...known, steps }, trx, file))) {
              throw new BackNotRecorded();
            }
            return true;
          });
        } catch (error) {
          if (!(error instanceof BackNotRecorded)) {
            throw error;
          }
        }
        if (restored) {
          await this.queueRelinkJobs(asset.id);
          return true;
        }
      }
    }
    return isMissing && this.putBackUnusedFile(asset, lead, byPerson);
  }

  /** The digests of a remembered file that is still the file that was read, and that nothing uses. */
  private async untrackedAsRead(file: FoundFile): Promise<FileDigests | undefined> {
    const settled = await this.settledUntrackedFile(file.path);
    if (
      !settled ||
      !file.sha1 ||
      !file.sha256 ||
      settled.size !== Number(file.sizeInBytes) ||
      settled.mtime.getTime() !== new Date(file.modifiedAt).getTime() ||
      (await isLockedPath(file.path)) ||
      (await this.mediaHealthRepository.getTrackedPaths([file.path])).has(file.path)
    ) {
      return;
    }
    return { sha1: file.sha1, sha256: file.sha256, sizeInBytes: settled.size };
  }

  /**
   * Whether the photo, read again just before its original goes back, is still missing and still to be put back: not
   * Locked nor deleted meanwhile, on a drive that is there, and with no file at its old path. Unless a person asks for
   * it, nor did one decide against it meanwhile.
   */
  private async isStillMissing(
    asset: Pick<MediaHealthAsset, 'id' | 'originalPath'>,
    digests: FileDigests,
    byPerson: boolean,
  ): Promise<boolean> {
    const [current] = await this.mediaHealthRepository.getAssets([asset.id]);
    return (
      !!current &&
      !current.isLocked &&
      !current.deletedAt &&
      !(await this.isLockedContents(digests)) &&
      (await this.canReach(asset.originalPath)) &&
      !(await this.storageRepository.checkFileExists(asset.originalPath)) &&
      (byPerson || !(await this.isPutBackDeclined(asset.id)))
    );
  }

  /** Whether any account's Locked photo has these contents: its owner decides about them. */
  private async isLockedContents({ sha1, sha256 }: FileDigests): Promise<boolean> {
    const photos = await this.assetRepository.getByChecksumsForAnyOwner([sha1, sha256]);
    return photos.some(({ isLocked }) => isLocked);
  }

  /**
   * Whether the put-back job can use this file for the photo, by the same check (`publishUpload`). One it would refuse
   * is not queued: the photo would never get as far as the search and the repair.
   */
  private async opensAs(asset: MediaHealthAsset, filePath: string, expected: FileDigests): Promise<boolean> {
    const { status } = await this.integrityService.validate({
      path: filePath,
      originalFileName: asset.originalFileName,
      type: asset.type,
      expected,
      deep: true,
    });
    return status === 'healthy' || status === 'unsupported';
  }

  /** The missing photo's original is this file from now on. False when the photo changed meanwhile. */
  private restoreFrom(
    asset: MediaHealthAsset,
    originalPath: string,
    digests: FileDigests,
    steps: FindingStep[],
    transaction: Transaction<DB>,
    byPerson: boolean,
  ): Promise<boolean> {
    const undo = {
      kind: 'relink',
      previousPath: asset.originalPath,
      originalPath,
      checksum: asset.checksum.toString('hex'),
    };
    const recordedSteps = steps.map((step) => (step.step === 'put-back' && !step.undo ? { ...step, undo } : step));
    return this.physicalFileRepository.restoreLostOriginal(
      {
        assetId: asset.id,
        expectedOriginalPath: asset.originalPath,
        originalPath,
        ...digests,
        reason: 'restored_from_untracked_file',
        finding: { evidence: { fixState: 'found-again' satisfies FixState }, steps: recordedSteps },
        respectDeclined: !byPerson,
      },
      transaction,
    );
  }

  /** The file that went back under the photo is remembered as that, which is what its Undo goes by. */
  private rememberPutBack(
    asset: MediaHealthAsset,
    file: Pick<FoundFile, 'path' | 'sizeInBytes' | 'modifiedAt' | 'sha1' | 'sha256' | 'steps'>,
    transaction: Transaction<DB>,
    known?: { revision?: string },
  ): Promise<boolean> {
    const previousPath = asset.originalPath;
    return this.foundFileRepository.upsertSorted(
      {
        ...file,
        outcome: 'back',
        reason: null,
        ownerId: asset.ownerId,
        assetId: asset.id,
        previousPath,
        steps: [...file.steps, { step: 'back', at: new Date().toISOString(), facts: { previousPath } }],
      },
      known,
      transaction,
    );
  }

  /**
   * FL-2458: the missing photo's original is in Unused files: it is moved into its owner's upload folder and goes back
   * under the photo and is remembered for its Undo, in one transaction. When any of it fails the file goes back to
   * Unused files, as it was there, and an older one is tried. Only a file last in the same account's library, and
   * never one that was or may have been Locked.
   */
  private async putBackUnusedFile(asset: MediaHealthAsset, lead: FindingStep[], byPerson: boolean): Promise<boolean> {
    // FL-2463: check the Upload folder first so an unreachable drive never hashes up to 20 files in Unused files
    if (!(await this.canReach(StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, 'probe')))) {
      return false;
    }
    const [stored] = await this.mediaHealthRepository.getAssetChecksums([asset.id]);
    if (!stored?.sha1 || !stored.sha256 || ![stored.sha1, stored.sha256].some((sum) => sum.equals(asset.checksum))) {
      return false;
    }
    const digests = { sha1: stored.sha1, sha256: stored.sha256, sizeInBytes: stored.sizeInBytes };
    const entries = await this.physicalFileTrashRepository.findByChecksum(
      digests.sha256,
      digests.sizeInBytes,
      asset.ownerId,
    );
    if (entries.length === 0 || (await this.isLockedContents(digests))) {
      return false;
    }
    for (const entry of entries) {
      if (
        entry.lastOwnerId !== asset.ownerId ||
        entry.wasLocked !== false ||
        !(await verifyStoredCopy(this.storageRepository, this.cryptoRepository, entry.path, {
          checksum: digests.sha256,
          sizeInBytes: digests.sizeInBytes,
        }))
      ) {
        continue;
      }
      if (await this.takeUnusedFile(asset, entry, digests, lead, byPerson)) {
        await this.queueRelinkJobs(asset.id);
        return true;
      }
      if (!(await this.isStillMissing(asset, digests, byPerson))) {
        // it was the photo or its drive that changed: no other file would do
        return false;
      }
    }
    return false;
  }

  /** Moves this entry of Unused files under the missing photo; false when it is, or is back, where it was. */
  private async takeUnusedFile(
    asset: MediaHealthAsset,
    entry: PhysicalFileTrashEntry,
    digests: FileDigests,
    lead: FindingStep[],
    byPerson: boolean,
  ): Promise<boolean> {
    const extension = path.extname(entry.originalFileName) || path.extname(entry.path);
    const target = StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${randomUUID()}${extension}`);
    if (!(await this.canReach(target))) {
      // the Upload drive is not there: the file would go into the bare folder it is mounted on
      return false;
    }
    try {
      const taken = await this.physicalFileTrashRepository.untrash(
        entry.id,
        target,
        (from, to) => moveFileWithin(this.storageRepository, from, to),
        async (trx, current) => {
          const steps = [...lead, putBackStep({ fromUnusedFiles: true })];
          if (
            // the entry, read again under its lock: the photo this file was last the original of may have been Locked
            current.wasLocked !== false ||
            // the drive and the photo being fixed, read again: moving a large file can take minutes
            !(await this.canReach(target)) ||
            !(await this.isStillMissing(asset, digests, byPerson)) ||
            !(await this.restoreFrom(asset, target, digests, steps, trx, byPerson))
          ) {
            throw new Error('the photo or its drive changed meanwhile');
          }
          const { mtime: modifiedAt } = await this.storageRepository.stat(target);
          if (!(await this.rememberPutBack(asset, { path: target, ...digests, modifiedAt, steps: [] }, trx))) {
            throw new Error('the found file changed meanwhile');
          }
        },
      );
      return !!taken;
    } catch (error) {
      this.logger.warn(`Library care left the original of ${asset.id} in Unused files: ${getErrorMessage(error)}`);
      return false;
    }
  }

  /**
   * Ask for the owner's shared search by contents (FL-1337): mark the finding as waiting for it and queue
   * the owner's one pending search, which collapses a burst of fixes into one walk of storage and feeds
   * each of them again when it is complete. Nothing is recorded about the search until then. A finding a
   * search already claimed is left to it (the search asked for here claims it again if that one stopped);
   * a person's Try again always asks afresh.
   */
  private async askForSearch(job: FixJob, asset: MediaHealthAsset, finding: MediaHealthFinding, lead: FindingStep[]) {
    const pending = (finding.evidence as Record<string, unknown> | null)?.searchPending;
    const claimed = typeof pending === 'object' && pending !== null && job.from !== 'person';
    if (!claimed || lead.length > 0) {
      await this.mediaHealthRepository.settleFinding({
        healthId: finding.id,
        evidence: claimed ? {} : { searchPending: true, ...(job.from === 'person' && { searchByPerson: true }) },
        steps: lead,
      });
    }
    // F8: never as a job of the run this fix is in, which keeps one search per owner and drops the next
    await this.jobRepository.queueOutsideRun([
      { name: JobName.MediaHealthLocateMissing, data: { userId: asset.ownerId, pending: true } },
    ]);
  }

  /**
   * What the owner's shared search found for this finding (its walk is complete): how many usable exact
   * copies, and the ones Frameleaf may relink by itself.
   */
  private async copiesFound(
    finding: MediaHealthFinding,
  ): Promise<{ copies: number; usable: MediaHealthCandidate[]; verified: MediaHealthCandidate[] }> {
    // An exact copy; a replacement for damage must decode too. An inexact match is never used.
    const copies = (await this.mediaHealthRepository.getCandidatesByHealthIds([finding.id])).filter(
      ({ status, evidence }) =>
        status === MediaHealthStatus.Found &&
        (finding.category === MediaHealthCategory.Missing ||
          (evidence as Record<string, unknown> | null)?.decodeValid === true),
    );
    // Only one Frameleaf may relink by itself: never from a recovery location
    const verified = copies.filter(
      (candidate) =>
        (candidate.resolution as Record<string, unknown> | null)?.autoRelinkable === true &&
        this.candidateRootKind(candidate) !== 'recovery',
    );
    return { copies: copies.length, usable: copies, verified };
  }

  /**
   * Put the one verified copy back as the asset's original, with the steps that say so. `wait` when the drive it
   * would be written to is not there (F2): nothing was written, and the fix waits for it.
   */
  private async putBackCopy(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    verified: MediaHealthCandidate[],
    steps: FindingStep[],
    byPerson = false,
  ): Promise<boolean | 'wait'> {
    if (verified.length !== 1) {
      return false;
    }
    const [candidate] = verified;
    // read again now: the search takes a while, and previews or metadata may have changed the asset
    const [current] = await this.mediaHealthRepository.getAssets([asset.id]);
    if (!current || current.deletedAt) {
      return false;
    }
    if (current.isLocked) {
      // FL-721: a Locked photo's original is sealed; a plain copy found elsewhere is never made its
      // original with no one looking. The person chooses.
      return false;
    }
    const evidence = { fixState: 'found-again' satisfies FixState };
    if (finding.category === MediaHealthCategory.Missing) {
      if (current.isExternal && !current.libraryId) {
        return false;
      }
      const source = await this.sourceFolderOf(candidate);
      if (source) {
        // F3: the library never comes to depend on the folders an import read from
        const copied = await this.copyBackFromSource(current, finding, candidate, source, steps);
        return copied === 'wait' ? 'wait' : copied === 'copied';
      }
      const item = await this.relinkInPlace(current.ownerId, finding, current, candidate, {
        evidence,
        steps: [
          ...steps,
          { step: 'put-back', outcome: 'ok', undo: { kind: 'relink', previousPath: current.originalPath } },
        ],
        unlessKept: !byPerson,
      });
      return item.status === MediaOperationItemStatus.Ok;
    }
    if (current.isExternal) {
      return false;
    }
    if (!(await this.canReach(this.libraryCarePath(current, '')))) {
      // F2: the copy and the changed file it replaces go into Library care's folder on the Upload drive
      return 'wait';
    }
    // a changed file is replaced by a published copy of its original and kept beside it, like a repair
    const item = await this.publishAndCommit(
      { id: current.ownerId, isAdmin: false },
      finding,
      current,
      candidate,
      MediaHealthCategory.Corrupt,
      {
        evidence,
        steps,
        kept: (retainedPath, after) => ({
          step: 'put-back',
          outcome: 'ok',
          undo: { kind: 'relink', previousPath: retainedPath, ...after },
        }),
        unlessKept: !byPerson,
      },
    );
    return item.status === MediaOperationItemStatus.Ok;
  }

  /**
   * FL-1472: a damaged photo's own bytes came in by upload. They take the damaged file's place as a found copy does
   * (`putBackCopy`): published into Library care's folder, the photo relinked to it, and the damaged file kept
   * beside it with Undo. Bytes that are the damaged file itself change nothing, and the finding stops asking for
   * an upload, so phones do not send them again. The upload is removed once it is done with: it is only a copy.
   *
   * FL-2458: with `keepSource` the bytes are a file found on the drive (`offerGoodCopy`), which is never removed.
   */
  @OnJob({ name: JobName.MediaHealthPutBackUpload, queue: QueueName.MediaHealth })
  async handlePutBackUpload(job: JobOf<JobName.MediaHealthPutBackUpload>): Promise<JobStatus> {
    // an attempt that throws keeps the upload, for the retry
    const status = await this.putBackUpload(job);
    if (job.keepSource) {
      return status;
    }
    // never a file the library uses: under the path's lock, a relink meanwhile may have made it someone's original
    await this.physicalFileRepository
      .deleteUnreferencedPath(job.path, () => this.storageRepository.unlink(job.path))
      .catch((error: unknown) =>
        this.logger.warn(`Library care kept the upload ${job.path}: ${getErrorMessage(error)}`),
      );
    return status;
  }

  private async putBackUpload(job: JobOf<JobName.MediaHealthPutBackUpload>) {
    const [asset] = await this.mediaHealthRepository.getAssets([job.id]);
    if (!asset || asset.deletedAt || asset.isExternal || (await this.isEncryptedOriginal(asset))) {
      return JobStatus.Skipped;
    }
    if (job.keepSource && (asset.isLocked || !(await this.canReach(asset.originalPath)))) {
      // FL-2458: nobody sent this file: a Locked photo is its owner's to decide about, and one on a drive that is
      // not there may be fine. The next check offers the file again.
      return JobStatus.Skipped;
    }
    const findings = await this.mediaHealthRepository.getFindingsForAsset(asset.id);
    const damaged = findings.find((finding) => wantsOriginal(finding));
    if (damaged) {
      return job.keepSource && (await this.isLeftByPerson(damaged))
        ? JobStatus.Skipped
        : this.putBackOverDamage(asset, damaged, job);
    }
    const repaired = findings.find((finding) => {
      const evidence = (finding.evidence ?? {}) as Record<string, unknown>;
      return (
        finding.category === MediaHealthCategory.Corrupt &&
        finding.status === MediaHealthStatus.Resolved &&
        !finding.dismissedAt &&
        evidence.repairedChecksum === asset.checksum.toString('hex') &&
        ['repaired', 'part-saved'].includes(evidence.fixState as string) &&
        typeof evidence.originalChecksum === 'string'
      );
    });
    return repaired && !(job.keepSource && (await this.isLeftByPerson(repaired)))
      ? this.putBackOverRepair(asset, repaired, job)
      : JobStatus.Skipped;
  }

  /**
   * FL-2458: whether a person decided about this damage: they chose to keep the photo as it is, or undid a fix of
   * it. A found file then never takes its place by itself. The history is asked too: a check that finds the damage
   * again after an Undo writes the finding anew, and only the Undo of a repair is kept on it.
   */
  private async isLeftByPerson(finding: MediaHealthFinding): Promise<boolean> {
    const evidence = (finding.evidence ?? {}) as Record<string, unknown>;
    if (evidence.autoRepairDeclined === true || evidence.fixState === ('left-as-is' satisfies FixState)) {
      return true;
    }
    const retriedAt =
      finding.category === MediaHealthCategory.Missing && typeof evidence.retriedAt === 'string'
        ? new Date(evidence.retriedAt).getTime()
        : undefined;
    const steps = await this.mediaHealthRepository.listSteps(finding.id);
    return steps.some((step) => isUndoneByPerson(step) && (retriedAt === undefined || step.at.getTime() > retriedAt));
  }

  /** An upload's bytes; undefined when it is gone. Any other read error throws: it may be the only good copy. */
  private async hashUpload(upload: string): Promise<FileDigests | undefined> {
    try {
      return await this.cryptoRepository.hashFileDigests(upload);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
  }

  /** The upload of a damaged photo's own bytes takes the damaged file's place, which is kept beside it. */
  private async putBackOverDamage(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    job: JobOf<JobName.MediaHealthPutBackUpload>,
  ): Promise<JobStatus> {
    const digests = await this.validateManagedCandidate(asset, job.path, await this.hashUpload(job.path));
    if (!digests) {
      return JobStatus.Skipped;
    }
    if (await this.matchesStoredChecksum(asset)) {
      // the file there is these very bytes: an upload can do no better, so none is asked for again;
      // merge only into resolution so a Keep chosen meanwhile stays
      await this.mediaHealthRepository.settleFinding({
        healthId: finding.id,
        evidence: {},
        resolution: { reuploadRecommended: false },
      });
      return JobStatus.Success;
    }
    const destination = await this.publishUpload(asset, finding, job.path, digests, 'upload');
    if (!destination) {
      return JobStatus.Skipped;
    }
    const committed = await this.mediaHealthRepository.replaceRepairedOriginal(
      await this.uploadRelink(asset, finding, destination, digests, job),
    );
    if (!committed) {
      // left unreferenced in the hidden folder, where a later upload of the same photo reuses it
      this.logger.log(`Library care left the upload of ${asset.id} unused: the photo or its finding changed`);
      return JobStatus.Skipped;
    }
    const after = { originalPath: destination, checksum: digests.sha256.toString('hex') };
    await this.retainDamagedOriginal(finding.id, (retainedPath) => ({
      step: 'put-back',
      outcome: 'ok',
      facts: job.keepSource ? { foundOnDrive: true } : { uploaded: true },
      undo: { kind: 'relink', previousPath: retainedPath, ...after },
    }));
    await this.queueRelinkJobs(asset.id);
    return JobStatus.Success;
  }

  /**
   * The true original of a photo Library care repaired came in: it takes the repair's place, with the bytes the
   * repair recorded as the original's. The repair stays in Library care's folder, for Undo; the damaged file stays
   * where the repair kept it.
   */
  private async putBackOverRepair(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    job: JobOf<JobName.MediaHealthPutBackUpload>,
  ): Promise<JobStatus> {
    const { originalChecksum, originalSha256 } = finding.evidence as Record<string, unknown>;
    const digests = await this.hashUpload(job.path);
    if (!digests) {
      return JobStatus.Skipped;
    }
    const uploaded = new Set([digests.sha1.toString('hex'), digests.sha256.toString('hex')]);
    if ([originalChecksum, originalSha256].every((value) => typeof value !== 'string' || !uploaded.has(value))) {
      return JobStatus.Skipped;
    }
    const destination = await this.publishUpload(asset, finding, job.path, digests, 'original');
    if (!destination) {
      return JobStatus.Skipped;
    }
    const relink = await this.uploadRelink(asset, finding, destination, digests, job);
    const committed = await this.mediaHealthRepository.restoreOriginalOverRepair({
      ...relink,
      steps: [
        ...(relink.steps ?? []),
        {
          step: 'put-back',
          outcome: 'ok',
          facts: { ...(job.keepSource ? { foundOnDrive: true } : { uploaded: true }), overRepair: true },
          undo: { kind: 'relink', previousPath: asset.originalPath },
        },
      ],
    });
    if (!committed) {
      this.logger.log(`Library care left the original of ${asset.id} unused: the photo or its repair changed`);
      return JobStatus.Skipped;
    }
    await this.queueRelinkJobs(asset.id);
    return JobStatus.Success;
  }

  /**
   * An upload Library care uses, decoded and published into its folder under a name fixed by the asset and finding
   * (a repeat reuses it). Undefined when it does not decode; throws while that cannot be told.
   */
  private async publishUpload(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    upload: string,
    digests: FileDigests,
    kind: 'upload' | 'original',
  ): Promise<string | undefined> {
    const decoded = await this.integrityService.validate({
      path: upload,
      originalFileName: asset.originalFileName,
      type: asset.type,
      expected: digests,
      deep: true,
    });
    // FL-1506: the caller removes the upload after any answer but a throw. A check that did not finish or a
    // drive that is away says nothing about these bytes, so the job fails and keeps them for its retry.
    if (decoded.status === 'timeout' || decoded.status === 'transient') {
      throw new Error(`Library care could not check the upload of ${asset.id} yet: ${decoded.reason}`);
    }
    // A format this server cannot decode (some RAW): both callers already matched the bytes to the checksum
    // on record, which is the proof that matters.
    if (decoded.status !== 'healthy' && decoded.status !== 'unsupported') {
      this.logger.log(`Library care did not use the upload of ${asset.id}: ${decoded.status}`);
      return;
    }
    const extension = path.extname(asset.originalFileName).toLowerCase();
    const destination = this.libraryCarePath(
      asset,
      `${asset.id}-${finding.id}-${kind}${/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ''}`,
    );
    if (!(await this.canReach(destination))) {
      throw new Error(`Library care could not use the upload of ${asset.id} yet: its drive is not there`);
    }
    await publishVerifiedCopy({
      source: upload,
      destination,
      expected: digests,
      hash: (filePath) => this.cryptoRepository.hashFileDigests(filePath),
    });
    return destination;
  }

  /** What relinking the photo to a published upload writes: it is found again, sent by a phone when one did. */
  private async uploadRelink(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    destination: string,
    digests: FileDigests,
    { device, keepSource }: JobOf<JobName.MediaHealthPutBackUpload>,
  ): Promise<ReplaceRepairedOriginal> {
    const stat = await this.storageRepository.stat(destination);
    return {
      assetId: asset.id,
      ownerId: asset.ownerId,
      healthId: finding.id,
      expectedUpdateId: asset.updateId,
      expectedChecksumAlgorithm: asset.checksumAlgorithm,
      expectedOriginalPath: asset.originalPath,
      expectedChecksum: asset.checksum,
      originalPath: destination,
      originalFileName: asset.originalFileName,
      ...digests,
      fileModifiedAt: stat.mtime,
      provenance: {
        recoveredBy: asset.ownerId,
        automatic: true,
        source: keepSource ? 'found-file' : 'upload',
        recoveredAt: new Date().toISOString(),
      },
      evidence: { fixState: 'found-again' satisfies FixState },
      ...(keepSource && { unlessKept: true }),
      steps: device ? [{ step: 'asked-phones', outcome: 'ok', facts: { device } }] : [],
      verifyCandidate: await this.verifiedBeforeLocks(destination),
    };
  }

  /**
   * F3: the folder an Immich import read its photos from that holds this copy, when the copy is there and not in
   * library storage (an import in place reads from inside library storage, and its copies are relinked as any).
   */
  private async sourceFolderOf(candidate: MediaHealthCandidate): Promise<string | undefined> {
    if (this.candidateRootKind(candidate)) {
      return;
    }
    return (await this.sourceRoots()).find((folder) => isPathWithin(folder, candidate.candidatePath));
  }

  /**
   * F3: a lost original found in a folder an Immich import read from is copied to the photo's own place in library
   * storage, verified and never over anything, as Cloud Backup puts one back. The file it was copied from is left
   * exactly as it is, so deleting the old app's data later never loses the photo. Its Undo moves the copy aside into
   * Library care, as a restore's does. The automatic put-back and a reviewer's relink (Task 11b, with `by`) both
   * come here. `wait` when the photo's drive is not there; `refused` for a photo whose own place is not in library
   * storage; `unverified` when the copy is gone or no longer the photo; `failed` when it could not be written (a
   * file at the photo's place is never replaced); `settled` when the problem was dismissed meanwhile.
   */
  private async copyBackFromSource(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    candidate: MediaHealthCandidate,
    folder: string,
    steps: FindingStep[],
    by?: string,
  ): Promise<'copied' | 'wait' | 'refused' | 'unverified' | 'failed' | 'settled'> {
    if (
      asset.isExternal ||
      [StorageFolder.Upload, StorageFolder.Library].every(
        (base) => !isPathWithin(StorageCore.getBaseFolder(base), asset.originalPath),
      )
    ) {
      // only a photo whose own place is in library storage gets a copy there
      return 'refused';
    }
    const source = await resolveInsideRoot(folder, candidate.candidatePath);
    const digests = source && (await this.validateManagedCandidate(asset, source));
    if (!source || !digests) {
      return 'unverified';
    }
    if (!(await this.canReach(asset.originalPath))) {
      return 'wait';
    }
    try {
      await publishVerifiedCopy({
        source,
        destination: asset.originalPath,
        expected: digests,
        hash: (filePath) => this.cryptoRepository.hashFileDigests(filePath),
      });
    } catch (error) {
      this.logger.warn(`Library care could not copy ${asset.id} back from ${source}: ${getErrorMessage(error)}`);
      return 'failed';
    }
    const settled = await this.mediaHealthRepository.settleFinding({
      healthId: finding.id,
      evidence: { fixState: 'found-again' satisfies FixState, searchPending: false },
      status: MediaHealthStatus.Relinked,
      steps: [
        ...steps,
        {
          step: 'put-back',
          outcome: 'ok',
          // copied, not linked: the library keeps a file of its own
          facts: { copied: true, ...(by && { by }) },
          undo: {
            kind: 'restore',
            previousPath: asset.originalPath,
            originalPath: asset.originalPath,
            checksum: asset.checksum.toString('hex'),
          },
        },
      ],
    });
    // the photo's own bytes are at its own path again either way: its details and previews are read again
    await this.queueRelinkJobs(asset.id);
    return settled ? 'copied' : 'settled';
  }

  /**
   * Repair a damaged JPEG without a person (design §3 step 3): FL-1273's repair, published into the
   * hidden Library Care folder, the asset relinked to it and the damaged file kept beside it. Its
   * refusals are FL-1273's (external libraries, encrypted Locked originals, anything but a JPEG) without
   * the owner check or the reviewed checksum: the repair is deterministic, it runs on the owner's
   * behalf, and Undo puts the damaged file back. `busy` when the image worker gave up or the photo
   * changed while it was repaired; `drive-away` when the Upload drive it is published to is not there.
   */
  private async repairAutomatically(
    finding: MediaHealthFinding,
    asset: MediaHealthAsset,
    steps: FindingStep[] = [],
  ): Promise<'repaired' | 'part-saved' | 'not-repaired' | 'busy' | 'drive-away'> {
    if (asset.isExternal || !isJpegFileName(asset.originalFileName) || (await this.isEncryptedOriginal(asset))) {
      return 'not-repaired';
    }
    if (!(await this.canReach(this.libraryCarePath(asset, '')))) {
      // F2: the repair goes into Library care's folder on the Upload drive, which is not there
      return 'drive-away';
    }
    let repaired: { destination: string; checksum: string; fixState: 'repaired' | 'part-saved' } | undefined;
    try {
      repaired = await this.withRepair(asset, async (outcome) => {
        const digests = await this.cryptoRepository.hashFileDigests(outcome.output);
        const record = this.repairRecord(outcome);
        const { committed, destination } = await this.publishRepair(
          asset,
          finding,
          { output: outcome.output, digests },
          {
            provenance: {
              recoveredBy: asset.ownerId,
              automatic: true,
              repairMethod: outcome.method,
              recoveredAt: new Date().toISOString(),
            },
            evidence: record.evidence,
            steps: [...steps, ...record.steps],
          },
        );
        // not committed: left unreferenced in the hidden folder, where the same repair reuses it
        return committed
          ? { destination, checksum: digests.sha256.toString('hex'), fixState: record.fixState }
          : undefined;
      });
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        return 'busy';
      }
      if (error instanceof BadRequestException || isAssetChecksumConstraint(error)) {
        this.logger.log(`Library care could not repair ${asset.id} by itself: ${getErrorMessage(error)}`);
        return 'not-repaired';
      }
      throw error;
    }
    if (!repaired) {
      return 'busy';
    }
    await this.retainDamagedOriginal(
      finding.id,
      this.keptDamaged({ originalPath: repaired.destination, checksum: repaired.checksum }),
    );
    await this.queueRelinkJobs(asset.id);
    return repaired.fixState;
  }

  /**
   * The original came back from Cloud Backup: record it, with what Undo needs. `retainedPath` is where a
   * changed file that was at its path was moved aside, for Undo to put back.
   */
  private async settleRestored(
    asset: MediaHealthAsset,
    finding: MediaHealthFinding,
    restore: LostOriginalRestore,
  ): Promise<void> {
    const [after = asset] = await this.mediaHealthRepository.getAssets([asset.id]);
    await this.mediaHealthRepository.settleFinding({
      healthId: finding.id,
      evidence: { fixState: 'restored' satisfies FixState },
      status:
        finding.category === MediaHealthCategory.Missing ? MediaHealthStatus.Relinked : MediaHealthStatus.Resolved,
      steps: [
        { step: 'checked-backups', outcome: 'ok', facts: backupFacts(restore) },
        {
          step: 'restored',
          outcome: 'ok',
          facts: { backup: 'cloud' },
          undo: {
            kind: 'restore',
            previousPath: asset.originalPath,
            originalPath: after.originalPath,
            checksum: after.checksum.toString('hex'),
            ...(restore.retainedPath && { retainedPath: restore.retainedPath }),
          },
        },
      ],
    });
    await this.queueRelinkJobs(asset.id);
  }

  /**
   * The file opens (F1): a photo whose preview failed, or that has none, gets its previews made again, since its
   * thumbnail job ended when it was handed over. They fail as a job of their own if they still can't be made, and
   * never come back here.
   */
  private async remakeLostPreviews(job: FixJob, asset: MediaHealthAsset): Promise<void> {
    if (job.from === 'preview' || !asset.previewPath || !asset.thumbnailPath) {
      // outside the run, which already holds the thumbnail job that handed this photo over (Task 11b)
      await this.jobRepository.queueOutsideRun([
        { name: JobName.AssetGenerateThumbnails, data: { id: asset.id, source: 'upload', afterCare: true } },
      ]);
    }
  }

  /** It opens and is the stored file: each open finding is settled, saying so, with no fix state left on it. */
  private async settleHealthy(open: MediaHealthFinding[]): Promise<JobStatus> {
    for (const finding of open) {
      await this.mediaHealthRepository.settleFinding({
        healthId: finding.id,
        evidence: { fixState: null },
        status: MediaHealthStatus.Resolved,
        steps: [{ step: 'checked', outcome: 'ok' }],
      });
    }
    return open.length > 0 ? JobStatus.Success : JobStatus.Skipped;
  }

  /** How the fix leaves an open finding, with its last steps, in one write. */
  private async settle(finding: MediaHealthFinding, fixState: FixState, steps: FindingStep[]): Promise<void> {
    // settled, it no longer waits for the shared search
    const waiting = !!(finding.evidence as Record<string, unknown> | null)?.searchPending;
    const evidence = { fixState, ...(waiting && { searchPending: false }) };
    if (!(await this.mediaHealthRepository.settleFinding({ healthId: finding.id, evidence, steps }))) {
      this.logger.log(`Library care left ${finding.id} as it is: it was resolved or dismissed meanwhile`);
    }
  }

  /**
   * Try a busy file again after its next wait (5, 30, then 120 minutes). The decoder's words that asked
   * are dropped, so the next try looks at the file itself rather than at the same words again.
   */
  private retryBusy(job: FixJob, attempt: number, changes: Partial<FixJob> = {}): Promise<JobStatus> {
    return this.putFixBack(job, {
      attempt: attempt + 1,
      delay: BUSY_RETRY_DELAYS_MS[attempt],
      message: undefined,
      ...changes,
    });
  }

  /**
   * A drive the fix needs is not there (Review Focus 1, F2): put the fix back for half an hour, recording nothing,
   * for at most a day of waits. Then it stops until the next file check or a person's Try again. The words that
   * asked are dropped: when the drive is back, the fix looks at the file itself.
   */
  private async waitForDrive(job: FixJob, asset: MediaHealthAsset, changes: Partial<FixJob> = {}) {
    const waits = job.waits ?? 0;
    if (waits >= MAX_DRIVE_WAITS) {
      this.logger.log(`Library care stopped waiting for a drive that ${asset.id} needs`);
      return JobStatus.Skipped;
    }
    return this.putFixBack(job, { waits: waits + 1, delay: FIX_WAIT_MS, message: undefined, ...changes });
  }

  /**
   * A file in the owner's Library care folder, the hidden folder on the Upload drive where repairs, put-back
   * copies and the files they replace are kept.
   */
  private libraryCarePath(asset: Pick<MediaHealthAsset, 'id' | 'ownerId'>, name: string): string {
    return path.join(
      path.dirname(StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, asset.id)),
      RECOVERY_FOLDER,
      name,
    );
  }

  /** Whether the drive a path is on can be reached: Frameleaf's own folders, or an external library's. */
  private async canReach(filePath: string): Promise<boolean> {
    const libraries = await this.libraryRepository.getAll().catch(() => []);
    return isFileRootReachable(this.storageRepository, filePath, libraries);
  }

  /** Put this fix back on its queue under its next key, after `delay` when given (FL-1337 ruling R1). */
  private async putFixBack(job: FixJob, changes: Partial<FixJob>): Promise<JobStatus> {
    await this.jobRepository.queue({
      name: JobName.MediaHealthFixAsset,
      data: { ...job, delay: undefined, ...changes, requeue: (job.requeue ?? 0) + 1 },
    });
    return JobStatus.Success;
  }

  /**
   * What is wrong with the file, in plain words (design §2a): from the decoder's words and the bytes. A file the
   * check calls unsupported (a format it does not decode, such as an InDesign file, some RAWs or an audio file) is not
   * supported rather than unreadable when nothing else is wrong with it (F5). Never a JPEG: one without a start
   * marker that won't decode is damaged.
   */
  private async causeOf(
    asset: MediaHealthAsset,
    message: string,
    matchesStoredChecksum: boolean | null,
    verdict?: Pick<CandidateValidation, 'status'>,
  ): Promise<FileCause> {
    try {
      const cause = classifyFileProblem({
        message,
        shape: await readFileShape(asset.originalPath),
        matchesStoredChecksum,
      });
      return cause === 'unreadable' &&
        verdict?.status === MediaHealthStatus.UnsupportedRaw &&
        !isJpegFileName(asset.originalFileName)
        ? 'not-supported'
        : cause;
    } catch (error) {
      // an I/O error is busy: never a verdict on the file
      this.logger.debug(`Could not read ${asset.id} to tell what is wrong with it: ${getErrorMessage(error)}`);
      return 'busy';
    }
  }

  /** The decoder's own words, or the check's reason when it gave none. */
  private decoderMessage(verdict: CandidateValidation): string {
    return verdict.message ?? (typeof verdict.evidence.reason === 'string' ? verdict.evidence.reason : '');
  }

  /** Whether the original is still the file Frameleaf stored; null without a file checksum or a read. */
  private async matchesStoredChecksum(asset: MediaHealthAsset): Promise<boolean | null> {
    if (
      asset.checksumAlgorithm !== ChecksumAlgorithm.sha1File &&
      asset.checksumAlgorithm !== ChecksumAlgorithm.sha256File
    ) {
      return null;
    }
    try {
      return (await this.cryptoRepository.hashFileMatching(asset.originalPath, asset.checksum)).equals(asset.checksum);
    } catch {
      return null;
    }
  }

  /**
   * The finding a fix records for damage nothing recorded yet: the check's verdict, or one from the cause.
   * A changed file that still opens is recorded as the checksum mismatch it is, never as a failed decode.
   */
  private damageVerdict(cause: FileCause, verdict: CandidateValidation | undefined, decoded: boolean) {
    if (decoded) {
      return {
        status: MediaHealthStatus.CorruptConfirmed,
        evidence: { reason: 'expected_mismatch', validationStatus: 'corrupt', cause },
        resolution: { reuploadRecommended: true },
      };
    }
    if (verdict && verdict.status !== MediaHealthStatus.Missing) {
      return { ...verdict, evidence: { ...verdict.evidence, cause } };
    }
    return {
      status:
        cause === 'not-supported'
          ? MediaHealthStatus.UnsupportedRaw
          : cause === 'busy'
            ? MediaHealthStatus.CorruptSuspect
            : MediaHealthStatus.CorruptConfirmed,
      evidence: { reason: 'decode_failed', cause },
      resolution: { reuploadRecommended: cause !== 'not-supported' && cause !== 'busy' },
    };
  }

  /** The owner's own folders (and the asset's external library), the only paths its history may name. */
  private async ownerFolders(asset: MediaHealthAsset): Promise<string[]> {
    const own = (await this.ownerRoots([asset.ownerId])).get(asset.ownerId) ?? [];
    const library = asset.libraryId ? await this.libraryRepository.get(asset.libraryId) : undefined;
    return [...own, ...(library?.importPaths ?? [])];
  }

  /**
   * FL-1337: put a lost or changed original back from Cloud Backup, verified against the photo's own
   * checksum and never replacing anything. `busy` while a backup or restore runs.
   */
  private restoreLostOriginal(assetId: string): Promise<LostOriginalRestore> {
    return this.cloudBackupService.restoreLostOriginal(assetId);
  }

  /**
   * FL-1337: the owner's phones and tablets that may still hold a lost photo: sessions of an iOS, iPadOS
   * or Android device used in the last 90 days. A phone is its session; its name is the model the app sends.
   */
  private async phonesToAsk(ownerId: string): Promise<Array<{ deviceId: string; name: string }>> {
    return this.phonesOf(await this.sessionRepository.getByUserId(ownerId));
  }

  private phonesOf(sessions: Array<{ id: string; deviceOS: string; deviceType: string; updatedAt: Date }>) {
    return sessions
      .filter((session) => isActivePhone(session))
      .map((session) => ({ deviceId: session.id, name: phoneName(session) }));
  }

  /** FL-1337: the caller's own lost originals, for their phones to look for (empty while phones are not asked). */
  async listLostOriginals(auth: AuthDto, { take, skip }: LostOriginalsQueryDto): Promise<LostOriginalsResponseDto> {
    if (!(await this.careSettings()).askPhones) {
      return { items: [], hasNextPage: false };
    }
    const rows = await this.mediaHealthRepository.listLostOriginals(auth.user.id, take, skip);
    return {
      items: rows.slice(0, take).map((row) => ({
        assetId: row.assetId,
        checksum: row.checksum.toString('base64'),
        originalFileName: row.originalFileName,
        fileCreatedAt: asDateTimeString(row.fileCreatedAt),
        fileSize: row.fileSize ?? null,
      })),
      hasNextPage: rows.length > take,
    };
  }

  /**
   * FL-1337: a phone says which lost originals it does not have. Each one is written once into the
   * history of the caller's own open finding; anything else (unknown, resolved, dismissed, in the Trash,
   * another account's) is ignored without a word. Once every phone has said so, the problem settles as
   * missing, in the write of the last report.
   */
  async recordPhoneChecked(auth: AuthDto, { deviceId, notHere }: LostOriginalsCheckedDto): Promise<void> {
    const sessionId = auth.session?.id;
    if (!sessionId || !(await this.careSettings()).askPhones) {
      return;
    }
    // SHA-1 (20 bytes) or SHA-256 (32 bytes, every upload since FL-1108), as the list gave them (FL-1347)
    const checksums = [...new Set(notHere)]
      .map((checksum) => Buffer.from(checksum, 'base64'))
      .filter((checksum) => checksum.length === 20 || checksum.length === 32);
    const findings = await this.mediaHealthRepository.findLostOriginals(auth.user.id, checksums);
    if (findings.length === 0) {
      return;
    }
    const phones = this.phonesOf(await this.sessionRepository.getByUserId(auth.user.id));
    const reporter = phones.find(({ deviceId: id }) => id === sessionId);
    if (!reporter) {
      // only a phone or tablet answers for the phones
      return;
    }
    await this.mediaHealthRepository.recordPhoneReport({
      findings,
      sessionId,
      device: reporter.name,
      deviceId,
      phones: phones.map((phone) => phone.deviceId),
    });
  }

  /* ------------------------------------------------------------------ */
  /* Damaged and missing files (FL-1337, design §5 and §7)               */
  /* ------------------------------------------------------------------ */

  /**
   * One page of a tab of Damaged and missing files. A member sees their own problems; an administrator
   * every account's, another account's without its picture and with only Try again to press. Hidden content
   * and Locked photos follow the reader's privacy, so another account's Locked photo is never listed, and
   * the reader's own only in their unlocked session. Partners and shared links see none.
   */
  async listFileProblems(auth: AuthDto, { tab, take, skip }: FileProblemListQueryDto): Promise<FileProblemPageDto> {
    const scope = { tab, ownerId: this.fileProblemOwner(auth), privacy: this.privacyFor(auth) };
    const [rows, total] = await Promise.all([
      this.mediaHealthRepository.listFileProblems({ ...scope, take, skip }),
      this.mediaHealthRepository.countFileProblems(scope),
    ]);
    return { items: rows.map((row) => this.fileProblemRow(auth, row)), total };
  }

  /** One problem and its history, oldest first, open or closed (Review Focus 5), as the list shows it. */
  async getFileProblem(auth: AuthDto, id: string): Promise<FileProblemDto> {
    const record = await this.fileProblemFor(auth, id);
    const steps = await this.mediaHealthRepository.listSteps(record.id);
    return {
      ...this.fileProblemRow(auth, record),
      steps: steps.map(({ at, step, outcome, facts }) => ({
        at: asDateTimeString(at),
        step,
        outcome,
        facts: shownFacts(facts),
      })),
    };
  }

  /**
   * The folders Look in a folder may search, by name: library storage and the caller's own external
   * libraries; for an administrator also every external library and the recovery folders and drives added
   * in Frameleaf Manager. Only folders the server can already see.
   */
  async getFileProblemFolders(auth: AuthDto): Promise<FileProblemFolderDto[]> {
    const { roots } = await this.getRoots(auth);
    return roots.map(({ id, label }) => ({ id, name: label }));
  }

  /**
   * Undo a fix, one photo at a time, the owner only (design §5). The fix is the newest step carrying what
   * Undo needs; nothing is undone when the photo changed since (Review Focus 3), and nothing is deleted:
   * - a repair: the photo is the kept damaged file again, and automatic repair never redoes it;
   * - a relink: the photo goes back to the file it used, missing there or the changed file kept aside;
   * - a restore: the restored file moves aside into Library care, and a changed file it replaced comes back.
   * The problem goes back to Needs you, with who undid it.
   */
  async undoFileProblemFix(auth: AuthDto, id: string): Promise<FileProblemDto> {
    const record = await this.ownFileProblem(auth, id);
    const fixState = this.fixStateOf(record);
    if (record.dismissedAt || !record.resolvedAt || !fixState || !FIXED_FILE_STATES.has(fixState)) {
      throw new BadRequestException(NOTHING_TO_UNDO);
    }
    await this.undoFix(record, auth.user.id, { by: auth.user.name, auth });
    return this.getFileProblem(auth, id);
  }

  /**
   * The Undo itself, for the owner (`by`) and for a repair an older engine made (`redo`: repairs only, and
   * automatic repair may repair the photo again).
   */
  private async undoFix(
    record: MediaHealthFinding,
    ownerId: string,
    { by, redo = false, auth }: { by?: string; redo?: boolean; auth?: AuthDto },
  ): Promise<void> {
    const fix = this.fixToUndo(record, await this.mediaHealthRepository.listSteps(record.id));
    if (!fix || (redo && fix.kind !== 'repair')) {
      throw new BadRequestException(NOTHING_TO_UNDO);
    }
    const others = await this.mediaHealthRepository.getFindingsForAsset(record.assetId);
    if (others.some((other) => other.id !== record.id && isOpenFinding(other))) {
      throw new ConflictException(OTHER_PROBLEM_OPEN);
    }
    const [asset] = await this.mediaHealthRepository.getAssets([record.assetId]);
    if (asset?.isLocked) {
      // Task 11b: a Locked photo's file is never changed by an Undo, whoever unlocked it; nothing is moved
      throw new ConflictException(UNDO_LOCKED);
    }
    const keptPaths = [fix.previousPath, fix.retainedPath].filter((keptPath): keptPath is string => !!keptPath);
    if (await this.keptFileSealed(asset?.ownerId ?? ownerId, keptPaths)) {
      // FL-1364: a kept file still sealed for Locked is never made the photo's file or put back as ciphertext
      throw new ConflictException(UNDO_KEPT_SEALED);
    }
    // a repair that stopped before it recorded what Undo needs: its repaired file says what it left, where the fix
    // left it or, once Folder layout moved it, where the photo is now
    const expectedChecksum = fix.checksum
      ? Buffer.from(fix.checksum, 'hex')
      : asset &&
        ((await this.cryptoRepository.hashFileMatching(fix.originalPath, asset.checksum).catch((): undefined => {})) ??
          (await this.cryptoRepository
            .hashFileMatching(asset.originalPath, asset.checksum)
            .catch((): undefined => {})));
    // F9: the photo's checksum, the Trash and its edits say whether it changed since the fix, not its path. The only
    // thing that moves a stored original is Frameleaf's own Folder layout, which runs right after every fix and
    // never changes the file; the repository holds the photo to the path read here.
    if (
      !asset ||
      asset.deletedAt ||
      asset.ownerId !== ownerId ||
      !expectedChecksum ||
      !asset.checksum.equals(expectedChecksum)
    ) {
      throw new ConflictException(UNDO_CHANGED);
    }
    const base = {
      healthId: record.id,
      assetId: asset.id,
      ownerId: asset.ownerId,
      stepId: fix.stepId,
      expectedOriginalPath: asset.originalPath,
      expectedChecksum,
      keptPaths,
      status:
        record.category === MediaHealthCategory.Missing
          ? MediaHealthStatus.Missing
          : MediaHealthStatus.CorruptConfirmed,
      steps: [{ step: 'undone', outcome: 'info', facts: by ? { by } : { redo } }] satisfies FindingStep[],
    };
    const result =
      fix.kind === 'restore'
        ? await this.undoRestore(record, asset, fix, base)
        : await this.undoRelink(record, asset, fix, base, redo);
    if (result === 'open') {
      throw new ConflictException(OTHER_PROBLEM_OPEN);
    }
    if (result === 'locked') {
      // put in Locked after the check above, before the undo held the photo: nothing was moved or relinked
      throw new ConflictException(UNDO_LOCKED);
    }
    if (result === 'sealed') {
      // FL-1364: sealed after the check above, found under the kept file's own path lock
      await this.queueKeptFileRetry(asset.ownerId);
      throw new ConflictException(UNDO_KEPT_SEALED);
    }
    if (result === 'shared') {
      const usedBy = auth ? await this.physicalFileRepository.getOwnOriginalSharer(auth, asset.id) : undefined;
      throw new ConflictException({
        message: 'Another photo uses the same file',
        code: 'original_shared',
        ...(usedBy && { usedBy }),
      });
    }
    if (result === 'duplicate') {
      if (redo) {
        // FL-2202: the library has the kept file as a photo of its own, so this engine never asks again at a start
        await this.mediaHealthRepository.settleFinding({
          healthId: record.id,
          evidence: { redoLeft: REPAIR_ENGINE },
          status: MediaHealthStatus.Resolved,
        });
      }
      throw new ConflictException(UNDO_DUPLICATE);
    }
    if (result === 'changed') {
      throw new ConflictException(UNDO_CHANGED);
    }
    // the photo's file changed: its details and previews are read again, as after a relink
    await this.queueRelinkJobs(asset.id);
  }

  /** A repair or a relink is undone by pointing the photo back at the file it used; no file moves. */
  private async undoRelink(
    record: MediaHealthFinding,
    asset: MediaHealthAsset,
    fix: FixToUndo,
    base: Omit<UndoFileFix, 'evidence'>,
    redo = false,
  ): Promise<UndoFileFixResult> {
    let relinkTo: NonNullable<UndoFileFix['relinkTo']> = { path: fix.previousPath, takeChecksum: false };
    let evidence: Record<string, unknown>;
    let checkShared = false;
    let onUndone: UndoFileFix['onUndone'];
    if (fix.kind === 'repair') {
      // the photo is the damaged file again: its checksum is that file's own, as when it was stored
      const digests = await this.cryptoRepository.hashFileDigests(fix.previousPath).catch((): undefined => {});
      if (!digests) {
        throw new ConflictException("The damaged file Frameleaf kept isn't there any more, so this can't be undone.");
      }
      relinkTo = { path: fix.previousPath, digests, takeChecksum: true };
      // a person's Undo is a no to automatic repair; an old repair being made again is not
      evidence = {
        fixState: 'cant-repair' satisfies FixState,
        partSaved: false,
        ...(redo ? { redoRepair: true } : { autoRepairDeclined: true }),
      };
    } else if (record.category === MediaHealthCategory.Missing) {
      // missing again where it was; the photo keeps its own checksum, which its copy matched
      evidence = { fixState: 'missing' satisfies FixState, partSaved: false };
      const foundFile = await this.foundFileRepository.getBackForAsset(asset.id);
      const isFoundPutBack =
        !!foundFile || (record.evidence as Record<string, unknown> | null)?.reason === 'restored_from_untracked_file';
      if (isFoundPutBack) {
        checkShared = true;
      }
      if (foundFile) {
        const movedTo = asset.originalPath !== foundFile.path ? asset.originalPath : undefined;
        // when the file was moved to the very place the photo pointed to before, point to where it was found
        const targetPath = movedTo === fix.previousPath ? foundFile.path : fix.previousPath;
        relinkTo = { path: targetPath, takeChecksum: false };
        const movedStat = movedTo ? await this.storageRepository.stat(movedTo).catch((): undefined => {}) : undefined;
        onUndone = async (trx) => {
          const { id: foundId, sortedAt: _sortedAt, ...known } = foundFile;
          const at = new Date().toISOString();
          await this.foundFileRepository.upsert(
            {
              ...known,
              ...(movedTo && {
                path: movedTo,
                ...(movedStat && { sizeInBytes: movedStat.size, modifiedAt: movedStat.mtime }),
              }),
              outcome: 'left',
              reason: null,
              previousPath: targetPath,
              steps: [
                ...foundFile.steps,
                {
                  step: 'undone',
                  at,
                  facts: { was: 'back', ...(movedTo && { foundAt: foundFile.path, movedTo }) },
                },
              ],
            },
            trx,
          );
          if (movedTo) {
            await this.foundFileRepository.delete(foundId, trx);
          }
        };
      }
    } else {
      // the changed file kept aside is the photo's file again, and still not the one Frameleaf stored
      if (!(await this.storageRepository.checkFileExists(fix.previousPath))) {
        throw new ConflictException("The changed file Frameleaf kept isn't there any more, so this can't be undone.");
      }
      evidence = { fixState: 'cant-repair' satisfies FixState, partSaved: false };
    }
    try {
      return await this.mediaHealthRepository.undoFix({
        ...base,
        relinkTo,
        evidence,
        ...(checkShared && { checkShared }),
        ...(onUndone && { onUndone }),
      });
    } catch (error) {
      if (isAssetChecksumConstraint(error)) {
        throw new ConflictException(UNDO_DUPLICATE);
      }
      throw error;
    }
  }

  /**
   * A restore put the original back at its own path: Undo moves it aside into the owner's Library care
   * folder and puts back the changed file it replaced, if there was one. The files move only once the
   * photo is proven unchanged, under the repository's lock, and go back where they were if the undo is not
   * recorded. Never while the drive that keeps the copies is not there.
   */
  private async undoRestore(
    record: MediaHealthFinding,
    asset: MediaHealthAsset,
    fix: FixToUndo,
    base: Omit<UndoFileFix, 'evidence'>,
  ): Promise<UndoFileFixResult> {
    const extension = path.extname(asset.originalPath).toLowerCase();
    const aside = this.libraryCarePath(
      asset,
      `${asset.id}-${record.id}.restored${/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ''}`,
    );
    if (!(await this.canReach(aside))) {
      throw new ConflictException(COPIES_DRIVE_AWAY);
    }
    // the file at its path must still be the one the restore put there
    const present = await this.cryptoRepository
      .hashFileMatching(asset.originalPath, asset.checksum)
      .catch((): undefined => {});
    if (!present?.equals(asset.checksum)) {
      throw new ConflictException(UNDO_CHANGED);
    }
    const { retainedPath } = fix;
    const moved: Array<[string, string]> = [];
    const move = async (from: string, to: string) => {
      await retainFile(from, to);
      moved.push([from, to]);
    };
    try {
      return await this.mediaHealthRepository.undoFix({
        ...base,
        moveFiles: async () => {
          await move(asset.originalPath, aside);
          if (retainedPath) {
            await move(retainedPath, asset.originalPath);
          }
        },
        evidence: { fixState: (retainedPath ? 'cant-repair' : 'missing') satisfies FixState, partSaved: false },
      });
    } catch (error) {
      for (const [from, to] of moved.toReversed()) {
        await retainFile(to, from).catch((error_: unknown) =>
          this.logger.warn(`Library care kept ${to} after an Undo that was not recorded: ${getErrorMessage(error_)}`),
        );
      }
      this.logger.warn(`Library care could not undo the restore of ${asset.id}: ${getErrorMessage(error)}`);
      throw new ServiceUnavailableException(
        "Frameleaf couldn't undo this just now, so nothing was changed. Try again later.",
      );
    }
  }

  /**
   * The damaged file a repair kept, for its owner to download (Task 11b): only while the newest fix Undo would undo
   * is a repair, and its kept file is there in the photo's own Library care folder, not a link out of it. Never for
   * a photo that is Locked now, even in its owner's unlocked session. The file is only read.
   */
  async getFileProblemKeptFile(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    const record = await this.ownFileProblem(auth, id);
    const [asset] = await this.mediaHealthRepository.getAssets([record.assetId]);
    if (!asset) {
      throw new NotFoundException(NO_KEPT_FILE);
    }
    if (asset.isLocked) {
      throw new ConflictException(KEPT_FILE_LOCKED);
    }
    const fix = this.fixToUndo(record, await this.mediaHealthRepository.listSteps(record.id));
    const folder = path.dirname(this.libraryCarePath(asset, 'kept'));
    const kept =
      fix?.kind === 'repair' && path.dirname(path.normalize(fix.previousPath)) === folder
        ? await resolveInsideRoot(folder, fix.previousPath)
        : undefined;
    if (!kept) {
      throw new NotFoundException(NO_KEPT_FILE);
    }
    if (await this.keptFileSealed(asset.ownerId, [kept])) {
      // FL-1364: still sealed for Locked; never handed out as ciphertext
      throw new ConflictException(KEPT_FILE_SEALED);
    }
    // named so it is never taken for the repaired photo; the route keeps it out of every cache (private, no-store)
    const extension = path.extname(record.originalFileName);
    return new FileDownloadResponse({
      path: kept,
      fileName: `${path.basename(record.originalFileName, extension)} (damaged)${extension || path.extname(kept)}`,
      contentType: mimeTypes.lookup(kept),
      cacheControl: CacheControl.None,
    });
  }

  /** Keep a problem as it is (the owner only, from Needs you): it moves to Left as they are, and stays there. */
  async keepFileProblem(auth: AuthDto, id: string): Promise<FileProblemDto> {
    const record = await this.ownFileProblem(auth, id);
    if (!this.needsYou(record)) {
      throw new BadRequestException('Only a photo that still needs you can be kept as it is.');
    }
    // open, so a later check keeps the person's choice; it no longer waits for the shared search
    const waiting = !!(record.evidence as Record<string, unknown> | null)?.searchPending;
    // `keptAt`: a fix that put itself back before this choice leaves it as it is when it carries on
    const kept = await this.mediaHealthRepository.settleFinding({
      healthId: record.id,
      evidence: {
        fixState: 'left-as-is' satisfies FixState,
        keptAt: new Date().toISOString(),
        ...(waiting && { searchPending: false }),
      },
      steps: [{ step: 'kept-as-is', outcome: 'info' }],
    });
    if (!kept) {
      throw new ConflictException('This photo changed meanwhile. Look at it again.');
    }
    return this.getFileProblem(auth, id);
  }

  /**
   * Try again: the fix starts from the beginning, for the owner or an administrator. A repair someone undid
   * stays declined, so it is never redone by itself; its owner repairs it with Repair….
   *
   * It supersedes every fix of the photo before it: `retriedAt` leaves one that carries on as it is, the
   * waiting ones are cancelled, a queued feed is replaced by this one, and it waits for one that is running.
   */
  async tryFileProblemAgain(auth: AuthDto, id: string): Promise<FileProblemDto> {
    const record = await this.fileProblemFor(auth, id);
    if (record.dismissedAt || record.assetDeletedAt) {
      throw new BadRequestException('This photo was dismissed or is in the Trash, so there is nothing to try again.');
    }
    // 1. The choice is recorded first, and only on a problem still open: one dismissed or settled meanwhile is
    //    refused with nothing queued or cancelled. From here a fix that carries on (and any put-back a running
    //    one makes later) gives way to this one.
    // 2. Then this fix is queued, and only after that are the waiting fixes cancelled, so they are never
    //    cancelled with nothing in their place. Its own key is not among the ones cancelled.
    // A problem already resolved has no open finding for a fix to carry on from: nothing to record.
    const retry = randomUUID();
    if (!record.resolvedAt) {
      const recorded = await this.mediaHealthRepository.settleFinding({
        healthId: record.id,
        // FL-1362: the fix this Try again queues is the one that runs; earlier ones waiting do nothing
        evidence: { retriedAt: new Date().toISOString(), retryId: retry },
      });
      if (!recorded) {
        throw new ConflictException('This photo changed meanwhile. Look at it again.');
      }
    }
    // FL-2466: re-enable automatic recovery for this photo if a previous put-back was undone
    await this.foundFileRepository.clearPutBackUndone(record.assetId);
    await this.jobRepository.queue({
      name: JobName.MediaHealthFixAsset,
      data: { id: record.assetId, from: 'person', attempt: 0, retry },
    });
    await this.jobRepository.cancelWaitingFixes(record.assetId);
    return this.getFileProblem(auth, id);
  }

  /**
   * Look in a folder (the owner only): a one-off search by contents of one folder the owner may search, as a
   * search Activity shows. It answers at once; when the search is done, `finishLookIn` records what it found
   * and puts back the one exact copy, as a fix does.
   */
  async lookInFolderForFileProblem(
    auth: AuthDto,
    id: string,
    { folderId }: FileProblemLookInDto,
  ): Promise<FileProblemDto> {
    const record = await this.ownFileProblem(auth, id);
    if (!this.needsYou(record)) {
      throw new BadRequestException('Frameleaf only looks for a photo that still needs you.');
    }
    if (record.category !== MediaHealthCategory.Missing && record.status !== MediaHealthStatus.CorruptConfirmed) {
      // a file that arrived damaged: every exact copy has the same damage
      throw new BadRequestException(
        'Frameleaf can only look for an exact copy of a missing photo, or of one that changed.',
      );
    }
    const folder = (await this.getFileProblemFolders(auth)).find((candidate) => candidate.id === folderId);
    if (!folder) {
      throw new ForbiddenException("That folder isn't one you can search.");
    }
    // only a folder the search walks for this photo: library storage and recovery folders for a stored
    // photo, its own library for an external one; any other would say it looked where it did not
    const [asset] = await this.mediaHealthRepository.getAssets([record.assetId]);
    if (asset?.isExternal && record.category !== MediaHealthCategory.Missing) {
      // an external library's photo is looked for only when it is missing: a changed one is its library's to fix
      throw new BadRequestException("Frameleaf can only look for an external library's photo when it is missing.");
    }
    const searchable = asset?.isExternal
      ? !!asset.libraryId && folder.id === libraryRootId(asset.libraryId)
      : folder.id === MANAGED_ROOT_ID || rootKindOf(folder.id) === 'recovery';
    if (!asset || !searchable) {
      throw new BadRequestException("Frameleaf can't look for this photo in that folder.");
    }
    await this.locateMissing(auth, { ids: [record.id], rootIds: [folder.id] }, { folder: folder.name });
    return this.getFileProblem(auth, id);
  }

  /**
   * A Look in a folder search is complete. Each problem it checked and that is still open gets
   * `searched-copy` with the folder's name and the copies found there, and the one exact copy there that
   * Frameleaf may use by itself is put back (`put-back`, with its Undo), as a fix does: never for a Locked
   * photo or from a recovery folder. A problem the search did not check gets nothing.
   */
  async finishLookIn(snapshot: MediaHealthLocateSnapshot, checkedIds: string[]): Promise<void> {
    const checked = new Set(checkedIds);
    const ids = snapshot.findingIds.filter((id) => checked.has(id));
    if (!snapshot.lookIn || ids.length === 0) {
      return;
    }
    const folders = new Set(snapshot.rootIds);
    const inFolder = (candidate: MediaHealthCandidate) => folders.has(this.candidateRootId(candidate) ?? '');
    const facts = { folder: snapshot.lookIn.folder };
    for (const finding of await this.mediaHealthRepository.getByIds(ids, snapshot.userId)) {
      if (!isOpenFinding(finding)) {
        continue;
      }
      const [asset] = await this.mediaHealthRepository.getAssets([finding.assetId]);
      if (!asset || asset.deletedAt) {
        continue;
      }
      const search = await this.copiesFound(finding);
      const copies = search.usable.filter((candidate) => inFolder(candidate));
      if (copies.length === 0) {
        await this.mediaHealthRepository.appendSteps(
          this.stepsOf(finding, [{ step: 'searched-copy', outcome: 'not-found', facts }]),
        );
        continue;
      }
      const found: FindingStep = { step: 'searched-copy', outcome: 'ok', facts: { ...facts, copies: copies.length } };
      const put = await this.putBackCopy(
        asset,
        finding,
        search.verified.filter((candidate) => inFolder(candidate)),
        [found],
      );
      if (put !== true) {
        // not put back (or its drive is not there now): the copies are recorded, and the person chooses
        await this.mediaHealthRepository.appendSteps(this.stepsOf(finding, [found]));
      }
    }
  }

  /** Remove goes through the Trash as usual (design §7): each open problem of a trashed photo says so. */
  @OnEvent({ name: 'AssetTrashAll' })
  async onAssetTrashAll({ assetIds, userId }: ArgOf<'AssetTrashAll'>): Promise<void> {
    try {
      const user = await this.userRepository.get(userId, {});
      await this.mediaHealthRepository.recordRemoved(assetIds, user?.name ? { by: user.name } : {});
    } catch (error) {
      this.logger.warn(
        `Library care could not record that ${assetIds.length} photos were removed: ${getErrorMessage(error)}`,
      );
    }
  }

  /** Whose problems a reader sees: their own, or every account's for an administrator. */
  private fileProblemOwner(auth: AuthDto): string | undefined {
    return auth.user.isAdmin ? undefined : auth.user.id;
  }

  private async fileProblemFor(auth: AuthDto, id: string): Promise<FileProblemRecord> {
    const record = await this.mediaHealthRepository.getFileProblem(
      id,
      this.fileProblemOwner(auth),
      this.privacyFor(auth),
    );
    if (!record) {
      throw new NotFoundException('Frameleaf has no record of this problem.');
    }
    return record;
  }

  /** A problem only its owner may act on: Undo, Keep as it is and Look in a folder. */
  private async ownFileProblem(auth: AuthDto, id: string): Promise<FileProblemRecord> {
    const record = await this.fileProblemFor(auth, id);
    if (record.ownerId !== auth.user.id) {
      throw new ForbiddenException(OWNER_ONLY);
    }
    return record;
  }

  private fixStateOf(record: Pick<MediaHealthFinding, 'evidence'>): string | null {
    const fixState = (record.evidence as Record<string, unknown> | null)?.fixState;
    return typeof fixState === 'string' ? fixState : null;
  }

  /** In Needs you: open, its photo in the library, and no fix settled it another way. */
  private needsYou(record: FileProblemRecord): boolean {
    const fixState = this.fixStateOf(record);
    return (
      !record.resolvedAt &&
      !record.dismissedAt &&
      !record.assetDeletedAt &&
      (fixState === null || NEEDS_FILE_STATES.has(fixState))
    );
  }

  /** A row as the reader may see it: another account's carries no picture and nothing to do but Try again. */
  private fileProblemRow(auth: AuthDto, record: FileProblemRecord): FileProblemRowDto {
    const own = record.ownerId === auth.user.id;
    return {
      id: record.id,
      assetId: record.assetId,
      ownerId: record.ownerId,
      ownerName: record.ownerName,
      originalFileName: record.originalFileName,
      category: record.category,
      fixState: this.fixStateOf(record),
      partSaved: (record.evidence as Record<string, unknown> | null)?.partSaved === true,
      line: record.line && {
        step: record.line.step,
        outcome: record.line.outcome,
        facts: shownFacts(record.line.facts),
      },
      updatedAt: asDateTimeString(record.updatedAt),
      pictureAllowed: own,
      canAct: own,
    };
  }

  /**
   * The fix Undo would undo: the newest step carrying what Undo needs, unless an Undo came after it. A repair
   * that stopped before it recorded its kept damaged file falls back on the file the problem still names.
   */
  private fixToUndo(record: MediaHealthFinding, steps: FileStep[]): FixToUndo | undefined {
    const last = steps.findLast(
      ({ step, undo }) => !!undo || step === 'undone' || step === 'repaired' || step === 'put-back',
    );
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
    const evidence = (record.evidence as Record<string, unknown> | null) ?? null;
    if (!last) {
      // FL-2466: an existing put-back from Found Files before it recorded a put-back step
      const previousPath =
        evidence?.reason === 'restored_from_untracked_file' ? text(evidence.previousPath) : undefined;
      return previousPath ? { kind: 'relink', previousPath, originalPath: record.originalPath } : undefined;
    }
    if (last.step === 'undone') {
      return;
    }
    if (!last.undo) {
      if (last.step === 'put-back') {
        const previousPath = text(evidence?.previousPath);
        return previousPath
          ? { kind: 'relink', stepId: last.id, previousPath, originalPath: record.originalPath }
          : undefined;
      }
      const retainedPath = text(evidence?.retainedPath);
      return retainedPath
        ? { kind: 'repair', stepId: last.id, previousPath: retainedPath, originalPath: record.originalPath }
        : undefined;
    }
    const kind = text(last.undo.kind);
    const previousPath = text(last.undo.previousPath);
    const originalPath = text(last.undo.originalPath);
    if (!kind || !UNDO_KINDS.has(kind) || !previousPath || !originalPath) {
      return;
    }
    return {
      kind: kind as FixToUndo['kind'],
      stepId: last.id,
      previousPath,
      originalPath,
      checksum: text(last.undo.checksum),
      retainedPath: text(last.undo.retainedPath),
    };
  }

  /**
   * Move confirmed damage to the trash (FL-69: now a durable bulk job).
   *
   * Destructive, so it keeps every gate it had: the typed confirmation, the PIN when the account has
   * one, evidence no older than a day, and a revalidation now, before anything is queued. The job
   * revalidates each item once more at the moment it moves it, and never touches unsupported RAW or
   * suspected damage. Trash is recoverable; nothing is deleted.
   */
  async deleteCorrupt(auth: AuthDto, dto: MediaHealthDeleteCorruptDto): Promise<MediaHealthBulkResponseDto> {
    if (dto.confirmText !== CORRUPT_MEDIA_DELETE_CONFIRM_TEXT) {
      throw new BadRequestException(`Type ${CORRUPT_MEDIA_DELETE_CONFIRM_TEXT} to move corrupt media to trash`);
    }

    const user = await this.userRepository.getForPinCode(auth.user.id);
    if (user?.pinCode && !auth.session?.hasElevatedPermission) {
      throw new ForbiddenException('Elevated PIN session is required to delete corrupt media');
    }

    const privacy = this.privacyFor(auth);
    const findings = await this.findingsFor(auth, dto.ids);
    const now = Date.now();
    // A finding still queued from a job that was cancelled before reaching it may be confirmed again.
    const accepted = findings.filter(
      (finding) =>
        finding.category === MediaHealthCategory.Corrupt &&
        (CORRUPT_DELETE_STATUSES.has(finding.status) || finding.status === MediaHealthStatus.TrashQueued) &&
        now - finding.checkedAt.getTime() <= CORRUPT_MEDIA_DELETE_RECENT_MS,
    );

    if (accepted.length === 0) {
      throw new BadRequestException('No recently confirmed corrupt media findings were selected');
    }

    const assets = await this.mediaHealthRepository.getAssets(
      accepted.map(({ assetId }) => assetId),
      auth.user.isAdmin ? undefined : auth.user.id,
      privacy,
    );
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    const queued: MediaHealthFinding[] = [];
    const resultStatusById = new Map<string, MediaHealthStatus>();

    for (const finding of accepted) {
      const asset = assetsById.get(finding.assetId);
      if (!asset) {
        continue;
      }
      if (await this.isEncryptedOriginal(asset)) {
        resultStatusById.set(finding.id, await this.releaseEncrypted(finding, asset));
        continue;
      }
      const result = await this.validateAssetIntegrity(asset);
      if (result && 'busy' in result) {
        // Not a verdict: the finding stays exactly as it is
        continue;
      }

      if (result?.status === MediaHealthStatus.CorruptConfirmed) {
        queued.push(finding);
        resultStatusById.set(finding.id, MediaHealthStatus.TrashQueued);
        continue;
      }

      const status = result?.status ?? MediaHealthStatus.Resolved;
      resultStatusById.set(finding.id, status);
      await this.mediaHealthRepository.upsertFinding({
        ...finding,
        expectedUpdateId: asset.updateId,
        status,
        severity: result ? MediaHealthSeverity.Warning : MediaHealthSeverity.Info,
        evidence: result?.evidence ?? { reason: 'trash_revalidation_passed' },
        resolution: result?.resolution ?? { trashSkipped: true },
        checkedAt: new Date(),
        resolvedAt: result ? null : new Date(),
      });
    }

    if (queued.length === 0) {
      throw new BadRequestException('Selected corrupt media no longer failed deletion revalidation');
    }

    await this.mediaHealthRepository.markStatus(
      queued.map(({ id }) => id),
      MediaHealthStatus.TrashQueued,
    );
    let operationId: string | null;
    try {
      operationId = await this.submitBulk(
        auth,
        MediaOperationBulkAction.TrashDamagedMedia,
        queued.map((finding) => ({ assetId: finding.assetId, findingId: finding.id })),
      );
    } catch (error) {
      // Nothing was queued: put the findings back as they were so they can be reviewed again.
      await this.mediaHealthRepository.markStatus(
        queued.map(({ id }) => id),
        MediaHealthStatus.CorruptConfirmed,
      );
      throw error;
    }

    return {
      results: findings.map((finding) => ({
        id: finding.id,
        success: resultStatusById.get(finding.id) === MediaHealthStatus.TrashQueued,
        status: resultStatusById.get(finding.id) ?? finding.status,
        error:
          resultStatusById.get(finding.id) === MediaHealthStatus.TrashQueued
            ? undefined
            : 'Finding is not recently confirmed corrupt or failed revalidation',
      })),
      operationId,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Durable bulk work (FL-69), called by BulkOperationService            */
  /* ------------------------------------------------------------------ */

  /**
   * Apply one reviewed finding from a Library Care bulk job, as the account that submitted it.
   *
   * `auth` is the worker's view of that account: elevated, because background work may reach its
   * owner's Locked media (owner decision, September 22, 2026). That is exactly why the checks here
   * never lean on elevation: an item that belongs to somebody else is only reachable by an
   * administrator, and never while it is Locked. Every file is read again now. A refusal that a retry
   * could not change is reported skipped; anything that might succeed later fails, and is retried
   * once by the runner.
   */
  async applyBulkEntry(
    auth: AuthDto,
    action: MediaOperationBulkAction,
    entry: BulkMediaHealthEntry,
  ): Promise<BulkOperationItem> {
    try {
      switch (action) {
        case MediaOperationBulkAction.RelinkMissingMedia: {
          return await this.relinkOne(auth, entry);
        }
        case MediaOperationBulkAction.RecoverDamagedMedia: {
          return await this.recoverOne(auth, entry);
        }
        case MediaOperationBulkAction.TrashDamagedMedia: {
          return await this.trashOne(auth, entry);
        }
        default: {
          return outcome(entry.assetId, MediaOperationItemStatus.Skipped, 'frameleaf_bulk_reason_validation');
        }
      }
    } catch (error) {
      this.logger.warn(`Library Care ${action} failed for ${entry.findingId}: ${bulkErrorMessage(error)}`);
      return transient(entry.assetId, bulkErrorMessage(error));
    }
  }

  private async relinkOne(auth: AuthDto, entry: BulkMediaHealthEntry): Promise<BulkOperationItem> {
    const target = await this.workerTarget(auth, entry, MediaHealthCategory.Missing);
    if ('outcome' in target) {
      return target.outcome;
    }
    const { finding, asset } = target;
    const id = entry.assetId;

    if (finding.status === MediaHealthStatus.Relinked && this.resolvedWith(finding, entry)) {
      // A batch applied again after a lost worker: this one is already done.
      return outcome(id, MediaOperationItemStatus.Ok);
    }
    if (finding.status !== MediaHealthStatus.Found) {
      return changed(id, 'The finding changed since it was reviewed');
    }

    const candidates = await this.mediaHealthRepository.getCandidatesByHealthIds([finding.id]);
    const candidate = candidates.find(({ id: candidateId }) => candidateId === entry.candidateId);
    if (!candidate || candidate.status !== MediaHealthStatus.Found) {
      return changed(id, 'The reviewed copy is no longer a verified match');
    }
    if (asset.isExternal && !asset.libraryId) {
      return changed(id, 'External asset no longer belongs to a library');
    }

    const kind = this.candidateRootKind(candidate);
    if (kind === 'recovery') {
      if (asset.isExternal) {
        return unverified(id, 'External originals are relinked within their own library');
      }
      return this.publishAndCommit(auth.user, finding, asset, candidate, MediaHealthCategory.Missing);
    }
    const source = await this.sourceFolderOf(candidate);
    if (source) {
      // F3, Task 11b: a reviewer's relink copies too; the library never comes to depend on an import's folders
      return this.copyBackReviewed(auth, finding, asset, candidates, candidate, source);
    }
    return this.relinkInPlace(auth.user.id, finding, asset, candidate);
  }

  /**
   * A reviewer's relink to a copy in a folder an Immich import read from (Task 11b): the copy goes into the photo's
   * own place in library storage, as the automatic put-back does, verified and never over anything, and the old
   * app's file is left as it is. Only the copy a relink could use: the one verified copy, or the one chosen.
   */
  private async copyBackReviewed(
    auth: AuthDto,
    finding: MediaHealthFinding,
    asset: MediaHealthAsset,
    candidates: MediaHealthCandidate[],
    candidate: MediaHealthCandidate,
    source: string,
  ): Promise<BulkOperationItem> {
    const id = asset.id;
    if (this.relinkCandidate(finding, candidates, auth)?.id !== candidate.id) {
      return changed(id, 'The reviewed copy is no longer the one to relink');
    }
    const result = await this.copyBackFromSource(asset, finding, candidate, source, [], auth.user.name);
    switch (result) {
      case 'copied': {
        return outcome(id, MediaOperationItemStatus.Ok);
      }
      case 'wait': {
        return transient(id, "The drive this photo is kept on can't be reached right now");
      }
      case 'refused': {
        return unverified(id, 'Only a photo kept in library storage can be copied back from these folders');
      }
      case 'unverified': {
        return unverified(id, 'Candidate no longer matches or could not be safely linked');
      }
      case 'failed': {
        return transient(id, "The copy couldn't be written to the photo's place");
      }
      case 'settled': {
        return changed(id, 'The finding changed during the relink');
      }
    }
  }

  /**
   * Link a missing original to its verified copy where the copy is (FL-69): library storage, or the
   * asset's own external library. The copy is hashed again now. FL-1337: a fix passes how it leaves the
   * finding and the steps it adds, written with the relink.
   */
  private async relinkInPlace(
    actorId: string,
    finding: MediaHealthFinding,
    asset: MediaHealthAsset,
    candidate: MediaHealthCandidate,
    fix?: FixWrite,
  ): Promise<BulkOperationItem> {
    const id = asset.id;
    const digests = await this.validateManagedCandidate(asset, candidate.candidatePath);
    if (!digests) {
      return unverified(id, 'Candidate no longer matches or could not be safely linked');
    }

    let stat: Awaited<ReturnType<StorageRepository['stat']>>;
    try {
      stat = await this.storageRepository.stat(candidate.candidatePath);
    } catch (error) {
      return transient(id, `Candidate is no longer readable: ${getErrorMessage(error)}`);
    }
    const input = {
      assetId: asset.id,
      candidateId: candidate.id,
      ownerId: asset.ownerId,
      healthId: finding.id,
      expectedUpdateId: asset.updateId,
      expectedChecksumAlgorithm: asset.checksumAlgorithm,
      expectedOriginalPath: asset.originalPath,
      originalPath: candidate.candidatePath,
      originalFileName: asset.originalFileName,
      expectedChecksum: asset.checksum,
      ...digests,
      fileModifiedAt: stat.mtime,
      provenance: { relinkedBy: actorId, ...(fix && { automatic: true }), rootId: this.candidateRootId(candidate) },
      ...(fix && { evidence: fix.evidence, steps: fix.steps, ...(fix.unlessKept && { unlessKept: true }) }),
      verifyCandidate: await this.verifiedBeforeLocks(candidate.candidatePath),
    };
    const relinked = asset.isExternal
      ? await this.mediaHealthRepository.relinkExternalAsset({ ...input, expectedLibraryId: asset.libraryId! })
      : await this.mediaHealthRepository.relinkManagedAsset(input);
    if (!relinked) {
      if (await this.alreadySettledWith(finding.id, candidate.id)) {
        return outcome(id, MediaOperationItemStatus.Ok);
      }
      return changed(id, 'Asset or finding changed during relink');
    }
    await this.queueRelinkJobs(asset.id);
    return outcome(id, MediaOperationItemStatus.Ok);
  }

  private async recoverOne(auth: AuthDto, entry: BulkMediaHealthEntry): Promise<BulkOperationItem> {
    const target = await this.workerTarget(auth, entry, MediaHealthCategory.Corrupt);
    if ('outcome' in target) {
      return target.outcome;
    }
    const { finding, asset } = target;
    const id = entry.assetId;

    if (finding.status === MediaHealthStatus.Resolved && this.resolvedWith(finding, entry)) {
      // Finish what a lost worker may have left: the damaged file goes to its retained place.
      await this.retainDamagedOriginal(finding.id);
      return outcome(id, MediaOperationItemStatus.Ok);
    }
    if (finding.status !== MediaHealthStatus.CorruptConfirmed) {
      // Unsupported RAW and suspected damage are never replaced.
      return changed(id, 'Only confirmed damage can be replaced');
    }
    if (await this.isEncryptedOriginal(asset)) {
      // FL-721 (spec §8.3): an encrypted Locked original is never repaired from a plain copy
      return changed(id, 'The original is encrypted in Locked');
    }
    if (asset.isExternal) {
      return unverified(id, 'External originals are relinked within their own library');
    }

    const candidates = await this.mediaHealthRepository.getCandidatesByHealthIds([finding.id]);
    const candidate = candidates.find(({ id: candidateId }) => candidateId === entry.candidateId);
    if (!candidate || candidate.status !== MediaHealthStatus.Found) {
      return changed(id, 'The reviewed copy is no longer a verified match');
    }
    return this.publishAndCommit(auth.user, finding, asset, candidate, MediaHealthCategory.Corrupt);
  }

  private async trashOne(auth: AuthDto, entry: BulkMediaHealthEntry): Promise<BulkOperationItem> {
    const target = await this.workerTarget(auth, entry, MediaHealthCategory.Corrupt, { allowTrashed: true });
    if ('outcome' in target) {
      return target.outcome;
    }
    const { finding, asset } = target;
    const id = entry.assetId;

    if (finding.status === MediaHealthStatus.Trashed) {
      // A batch applied again after a lost worker: this one is already in the trash.
      return outcome(id, MediaOperationItemStatus.Ok);
    }
    if (asset.deletedAt) {
      return changed(id, 'Already in the trash');
    }
    if (finding.status !== MediaHealthStatus.TrashQueued) {
      // Only a finding that passed the typed confirmation and revalidation at submit is ever moved.
      return changed(id, 'The finding was not confirmed for the trash');
    }
    if (await this.isEncryptedOriginal(asset)) {
      await this.releaseEncrypted(finding, asset);
      return outcome(
        id,
        MediaOperationItemStatus.Skipped,
        'frameleaf_bulk_reason_media_health_not_damaged',
        'The original is encrypted in Locked, so it was kept',
      );
    }

    const result = await this.validateAssetIntegrity(asset);
    if (result && 'busy' in result) {
      // FL-1353: no verdict (busy, timed out), so nothing changes; a suspect was written here before
      return transient(id, 'The original could not be checked just now');
    }
    if (result?.status === MediaHealthStatus.CorruptConfirmed) {
      if (!(await this.mediaHealthRepository.trashCorruptIfUnchanged({ healthId: finding.id, asset }))) {
        return changed(id, 'Asset or finding changed before it was moved to the trash');
      }
      await this.eventRepository.emit('AssetTrashAll', { assetIds: [asset.id], userId: asset.ownerId });
      return outcome(id, MediaOperationItemStatus.Ok);
    }

    // Revalidation no longer confirms damage: the item is kept and the finding says why.
    await this.mediaHealthRepository.upsertFinding({
      ...finding,
      expectedUpdateId: asset.updateId,
      runId: finding.runId,
      status: result?.status ?? MediaHealthStatus.Resolved,
      severity: result ? MediaHealthSeverity.Warning : MediaHealthSeverity.Info,
      evidence: result?.evidence ?? { reason: 'revalidation_passed' },
      resolution: result?.resolution ?? { trashSkipped: true },
      checkedAt: new Date(),
      resolvedAt: result ? null : new Date(),
    });
    return outcome(
      id,
      MediaOperationItemStatus.Skipped,
      'frameleaf_bulk_reason_media_health_not_damaged',
      'Revalidation did not confirm damage, so it was kept',
    );
  }

  /**
   * Publish a verified copy into library storage and point the asset at it (FL-69).
   *
   * The candidate is resolved inside its search location again (a link or a moved folder cannot
   * lead outside it), hashed against the original's recorded checksum and decoded. The copy goes to
   * a hidden Library Care folder in the owner's upload storage under a name fixed by the asset and
   * the finding, so a repeated attempt finds its own earlier copy instead of writing another. The
   * old path is never written to: for damage, the damaged file stays exactly where it is.
   *
   * `actor` is who recovers it: the reviewer, or (FL-1337) the owner when a fix does it by itself, which
   * passes how it leaves the finding and the steps it adds.
   */
  private async publishAndCommit(
    actor: { id: string; isAdmin: boolean },
    finding: MediaHealthFinding,
    asset: MediaHealthAsset,
    candidate: MediaHealthCandidate,
    category: MediaHealthCategory,
    fix?: FixWrite,
  ): Promise<BulkOperationItem> {
    const id = asset.id;
    const roots = await this.searchRoots();
    const root = rootForPath(roots, candidate.candidatePath);
    if (!root || root.kind === 'library' || (root.kind === 'recovery' && !actor.isAdmin)) {
      return unverified(id, 'The location of this copy is no longer available');
    }

    const rootPath = root.paths.find((folder) => isPathWithin(folder, candidate.candidatePath));
    const source = rootPath ? await resolveInsideRoot(rootPath, candidate.candidatePath) : undefined;
    if (!source) {
      return unverified(id, 'The copy is gone or now resolves outside its location');
    }

    const digests = await this.validateManagedCandidate(asset, source);
    if (!digests) {
      return unverified(id, 'The copy does not match the original checksum');
    }

    const decoded = await this.integrityService.validate({
      path: source,
      originalFileName: asset.originalFileName,
      type: asset.type,
      expected: { sha1: digests.sha1, sha256: digests.sha256, sizeInBytes: digests.sizeInBytes },
      deep: true,
    });
    if (decoded.status === 'timeout' || decoded.status === 'transient') {
      return transient(id, `Validation did not finish: ${decoded.reason}`);
    }
    if (decoded.status !== 'healthy') {
      return unverified(id, `The copy did not validate: ${decoded.reason}`);
    }

    let stat: Awaited<ReturnType<StorageRepository['stat']>>;
    try {
      stat = await this.storageRepository.stat(source);
    } catch (error) {
      return transient(id, `The copy is no longer readable: ${getErrorMessage(error)}`);
    }

    const extension = path.extname(asset.originalFileName).toLowerCase();
    const name = `${asset.id}-${finding.id}${/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : ''}`;
    const destination = this.libraryCarePath(asset, name);
    if (!(await this.canReach(destination))) {
      // F2: never into the empty mount point of the Upload drive, which would hide the copy once it is back
      return transient(id, COPIES_DRIVE_AWAY);
    }
    await publishVerifiedCopy({
      source,
      destination,
      expected: digests,
      hash: (filePath) => this.cryptoRepository.hashFileDigests(filePath),
    });

    const committed = await this.mediaHealthRepository.relinkManagedAsset({
      assetId: asset.id,
      candidateId: candidate.id,
      ownerId: asset.ownerId,
      healthId: finding.id,
      expectedUpdateId: asset.updateId,
      expectedChecksumAlgorithm: asset.checksumAlgorithm,
      expectedOriginalPath: asset.originalPath,
      originalPath: destination,
      originalFileName: asset.originalFileName,
      expectedChecksum: asset.checksum,
      ...digests,
      fileModifiedAt: stat.mtime,
      category,
      candidatePath: candidate.candidatePath,
      provenance: {
        recoveredBy: actor.id,
        ...(fix && { automatic: true }),
        rootId: root.id,
        rootKind: root.kind,
        rootLabel: root.label,
        recoveredAt: new Date().toISOString(),
      },
      ...(fix && { evidence: fix.evidence, steps: fix.steps, ...(fix.unlessKept && { unlessKept: true }) }),
      verifyCandidate: await this.verifiedBeforeLocks(destination),
    });
    if (!committed) {
      // A replayed batch may find its own earlier commit: that is this entry done, not a change.
      if (await this.alreadySettledWith(finding.id, candidate.id)) {
        await this.retainDamagedOriginal(finding.id);
        return outcome(id, MediaOperationItemStatus.Ok);
      }
      // The published copy is left in the hidden folder, unreferenced: deleting it here could race a
      // concurrent attempt that did commit it. A retry of this finding reuses it.
      this.logger.warn(`Library Care recovery of ${finding.id} did not commit; ${destination} was kept`);
      return changed(id, 'Asset or finding changed during recovery');
    }

    if (category === MediaHealthCategory.Corrupt) {
      const after = { originalPath: destination, checksum: digests.sha256.toString('hex') };
      const kept = fix?.kept;
      await this.retainDamagedOriginal(finding.id, kept && ((retainedPath) => kept(retainedPath, after)));
    }
    await this.queueRelinkJobs(asset.id);
    return outcome(id, MediaOperationItemStatus.Ok);
  }

  /**
   * The finding and asset a bulk entry names, read now and without an interactive privacy filter
   * (background work sees everything), then held to the rules a person would be held to.
   */
  private async workerTarget(
    auth: AuthDto,
    entry: BulkMediaHealthEntry,
    category: MediaHealthCategory,
    options: { allowTrashed?: boolean } = {},
  ): Promise<{ finding: MediaHealthFinding; asset: MediaHealthAsset } | { outcome: BulkOperationItem }> {
    const id = entry.assetId;
    const [finding] = await this.mediaHealthRepository.getByIds([entry.findingId]);
    if (!finding || finding.assetId !== entry.assetId || finding.category !== category) {
      return { outcome: outcome(id, MediaOperationItemStatus.Skipped, 'frameleaf_bulk_reason_not_found') };
    }

    const [asset] = await this.mediaHealthRepository.getAssets([finding.assetId]);
    if (!asset || (asset.deletedAt && !options.allowTrashed)) {
      return { outcome: outcome(id, MediaOperationItemStatus.Skipped, 'frameleaf_bulk_reason_not_found') };
    }

    // Another account's original: an administrator's to repair, never while it is Locked.
    if (asset.ownerId !== auth.user.id && (!auth.user.isAdmin || asset.isLocked)) {
      return { outcome: outcome(id, MediaOperationItemStatus.Skipped, 'frameleaf_bulk_reason_no_permission') };
    }

    return { finding, asset };
  }

  /** True when a settled finding was settled by this very entry, so replaying it is a success. */
  private resolvedWith(finding: MediaHealthFinding, entry: BulkMediaHealthEntry) {
    const resolution = (finding.resolution ?? {}) as Record<string, unknown>;
    return !!entry.candidateId && resolution.candidateId === entry.candidateId;
  }

  /** Read the finding again after a refused commit: was it settled by this very candidate? */
  private async alreadySettledWith(findingId: string, candidateId: string) {
    const [current] = await this.mediaHealthRepository.getByIds([findingId]);
    return (
      !!current &&
      (current.status === MediaHealthStatus.Relinked || current.status === MediaHealthStatus.Resolved) &&
      this.resolvedWith(current, { assetId: current.assetId, findingId, candidateId })
    );
  }

  /**
   * Keep a replaced damaged original, out of the way (FL-69).
   *
   * After a recovery the damaged file is no longer any asset's original. Left where it was, the
   * untracked-file crawler would bring the damage back as a new item the next time the library is
   * scanned — and a record on the finding cannot prevent that for ever, because findings are replaced
   * and deleted with their asset. So the file moves into the hidden Library Care folder next to the
   * recovered copy, which the crawler never enters. It is moved, never copied over anything: the move
   * is a hard link to a new name followed by removing the old name, and an existing name is never
   * replaced. A file some other asset still uses as its original is left exactly where it is.
   * Safe to repeat: a file already retained, or already gone, is left alone.
   *
   * FL-1337: `kept` is the history step for the kept file, given where it ended up; it is written with
   * the new place, or on its own when the file stays where it was.
   */
  private async retainDamagedOriginal(findingId: string, kept?: (retainedPath: string) => FindingStep): Promise<void> {
    const [finding] = await this.mediaHealthRepository.getByIds([findingId]);
    const evidence = (finding?.evidence ?? {}) as Record<string, unknown>;
    const retained = typeof evidence.retainedPath === 'string' ? evidence.retainedPath : undefined;
    if (!finding || !retained) {
      return;
    }
    const keptWhere = async () => {
      if (kept) {
        await this.mediaHealthRepository.appendSteps(this.stepsOf(finding, [kept(retained)]));
      }
    };
    if (retained.split(path.sep).includes(RECOVERY_FOLDER)) {
      return keptWhere();
    }

    if (await this.mediaHealthRepository.isOriginalPathInUse(retained)) {
      return keptWhere();
    }

    // Next to the recovered copy, which already lives in the Library Care folder.
    const recovered = path.dirname(finding.originalPath);
    const folder = path.basename(recovered) === RECOVERY_FOLDER ? recovered : path.join(recovered, RECOVERY_FOLDER);
    const extension = path.extname(retained).toLowerCase();
    const suffix = /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : '';
    const destination = path.join(folder, `${finding.assetId}-${finding.id}.damaged${suffix}`);
    const libraries = await this.libraryRepository.getAll().catch(() => []);
    if (!(await isFileRootReachable(this.storageRepository, destination, libraries))) {
      // Review Focus 1: never moved into the empty mount point of a drive that is not there, which would hide
      // it once the drive is back. It stays where it is, still recorded and never overwritten.
      this.logger.log(`Library care left the damaged file of ${finding.assetId} where it is until its drive is back`);
      return keptWhere();
    }
    try {
      const moved = this.mediaHealthRepository.moveRetainedOriginalIfUnused
        ? await this.mediaHealthRepository.moveRetainedOriginalIfUnused(retained, destination, () =>
            retainFile(retained, destination),
          )
        : (await retainFile(retained, destination), true);
      if (!moved) {
        return keptWhere();
      }
    } catch (error) {
      // Still recorded on the finding, and still not overwritten or lost: only its place is unchanged.
      this.logger.warn(`Could not move retained damaged file ${retained}: ${getErrorMessage(error)}`);
      return keptWhere();
    }
    if (kept) {
      await this.mediaHealthRepository.setRetainedPath(finding.id, destination, [kept(destination)]);
    } else {
      await this.mediaHealthRepository.setRetainedPath(finding.id, destination);
    }
  }

  /** Steps as the history of this finding (FL-1337). */
  private stepsOf(finding: Pick<MediaHealthFinding, 'id' | 'assetId'>, steps: FindingStep[]): NewFileStep[] {
    return steps.map((step) => ({ ...step, healthId: finding.id, assetId: step.assetId ?? finding.assetId }));
  }

  /**
   * The candidate a relink uses: the only verified copy, or the one the reviewer chose among several.
   * A search that is still incomplete verifies nothing (`autoRelinkable` stays false until it ends).
   */
  private relinkCandidate(finding: MediaHealthFinding, candidates: MediaHealthCandidate[], auth: AuthDto) {
    if (finding.status !== MediaHealthStatus.Found) {
      return;
    }
    const verified = candidates.filter(
      (candidate) =>
        candidate.status === MediaHealthStatus.Found &&
        (candidate.resolution as Record<string, unknown> | null)?.autoRelinkable === true &&
        (auth.user.isAdmin || this.candidateRootKind(candidate) !== 'recovery'),
    );
    const chosenId = (finding.resolution as Record<string, unknown> | null)?.chosenCandidateId;
    const chosen = verified.find(({ id }) => id === chosenId);
    return chosen ?? (verified.length === 1 ? verified[0] : undefined);
  }

  private candidateRootId(candidate: MediaHealthCandidate): string | null {
    const rootId = (candidate.evidence as Record<string, unknown> | null)?.rootId;
    return typeof rootId === 'string' ? rootId : null;
  }

  /** Where a candidate was found. Candidates recorded before FL-69 were library storage or a library. */
  private candidateRootKind(candidate: MediaHealthCandidate) {
    const rootId = this.candidateRootId(candidate);
    return rootId ? rootKindOf(rootId) : undefined;
  }

  /** Queue a Library Care bulk job for the accepted entries, or nothing when there are none. */
  private async submitBulk(
    auth: AuthDto,
    action: MediaOperationBulkAction,
    entries: BulkMediaHealthEntry[],
  ): Promise<string | null> {
    if (entries.length === 0) {
      return null;
    }
    const operation = await this.mediaOperationService.createBulk(
      auth,
      {
        action,
        assetIds: entries.map(({ assetId }) => assetId),
        payload: { mediaHealth: entries },
        scope: { source: 'library-care' },
      },
      { libraryCare: true },
    );
    return operation.id;
  }

  /* ------------------------------------------------------------------ */
  /* Durable scans and searches (FL-69), run by MediaHealthOperationService */
  /* ------------------------------------------------------------------ */

  /** A scan already under way answers with itself; a search under way has to finish first. */
  private async startDurableScan(
    auth: AuthDto,
    { assetIds }: Partial<MediaHealthScanDto> = {},
    resumeFrom?: MediaHealthScanResult,
  ): Promise<DurableScan> {
    // FL-737: chosen photos are scanned only where this person may see them, as their findings are listed.
    const scoped = assetIds
      ? (
          await this.mediaHealthRepository.getAssets(
            [...new Set(assetIds)],
            auth.user.isAdmin ? undefined : auth.user.id,
            this.privacyFor(auth),
          )
        ).map(({ id }) => id)
      : undefined;
    if (scoped?.length === 0) {
      throw new BadRequestException('None of these photos can be scanned');
    }
    return this.mediaHealthRepository.withLibraryCareLock(auth.user.id, () =>
      this.admitDurableScan(auth.user.id, { assetIds: scoped, resumeFrom: scoped ? undefined : resumeFrom }),
    );
  }

  private async admitDurableScan(
    ownerId: string,
    options: {
      changedSince?: string;
      slice?: { after: string | null; to: string | null };
      scheduled?: boolean;
      skipUntrackedRestore?: boolean;
      assetIds?: string[];
      resumeFrom?: MediaHealthScanResult;
    } = {},
  ): Promise<DurableScan> {
    const active = await this.activeJob(ownerId);
    if (active) {
      const snapshot = parseMediaHealthSnapshot(active.snapshot);
      // FL-737: the scan under way answers only for photos it covers: a full scan covers any, a scan of
      // chosen photos only those, and an incremental one only changed photos, so none chosen here and
      // not a whole-library scan someone asked for (a scheduled one may share it: the next night catches up).
      const covered =
        snapshot.mode === 'scan' &&
        (options.assetIds
          ? snapshot.assetIds
            ? options.assetIds.every((id) => snapshot.assetIds!.includes(id))
            : !snapshot.changedSince
          : !snapshot.assetIds && (!snapshot.changedSince || !!options.scheduled));
      if (snapshot.mode === 'scan' && covered) {
        return { missingRunId: snapshot.missingRunId, corruptRunId: snapshot.corruptRunId, operationId: active.id };
      }
      if (snapshot.mode === 'scan') {
        throw new ConflictException('A scan of other photos is running. Wait for it or cancel it first.');
      }
      throw new ConflictException('A search for originals is running. Wait for it or cancel it first.');
    }

    const [missingRun, corruptRun] = await Promise.all([
      this.mediaHealthRepository.createRun(MediaHealthCategory.Missing, ownerId),
      this.mediaHealthRepository.createRun(MediaHealthCategory.Corrupt, ownerId),
    ]);
    const snapshot: MediaHealthOperationSnapshot = {
      mode: 'scan',
      userId: ownerId,
      missingRunId: missingRun.id,
      corruptRunId: corruptRun.id,
      ...(options.changedSince && { changedSince: options.changedSince }),
      ...(options.changedSince && options.slice && { slice: options.slice }),
      ...(options.scheduled && { scheduled: true }),
      ...(options.skipUntrackedRestore && { skipUntrackedRestore: true }),
      ...(options.assetIds && { assetIds: options.assetIds }),
    };
    try {
      // Total is counted again at the first claim: the library may have grown since the stopped scan.
      const resume = options.resumeFrom?.cursor ? { ...options.resumeFrom, total: null, restored: false } : null;
      const operation = await this.createHealthOperation(ownerId, snapshot, null, resume);
      return { missingRunId: missingRun.id, corruptRunId: corruptRun.id, operationId: operation.id };
    } catch (error) {
      const failure = { status: 'failed' as const, error: getErrorMessage(error) };
      await Promise.allSettled([
        this.mediaHealthRepository.finishRun(missingRun.id, failure),
        this.mediaHealthRepository.finishRun(corruptRun.id, failure),
      ]);
      throw error;
    }
  }

  private async activeJob(ownerId: string): Promise<MediaOperation | undefined> {
    const { items } = await this.mediaOperationRepository.list({
      ownerId,
      kind: MediaOperationKind.MediaHealth,
      statuses: ACTIVE_MEDIA_OPERATION_STATUSES,
      includeDismissed: true,
      take: 1,
      skip: 0,
    });
    return items[0];
  }

  private async requireNoActiveJob(ownerId: string) {
    if (await this.activeJob(ownerId)) {
      throw new HttpException(
        'A Library Care scan or search is already running. Wait for it or cancel it first.',
        HttpStatus.CONFLICT,
      );
    }
  }

  private createHealthOperation(
    ownerId: string,
    snapshot: MediaHealthOperationSnapshot,
    total: number | null,
    result: MediaHealthScanResult | null = null,
  ) {
    return this.mediaOperationRepository.create({
      ownerId,
      kind: MediaOperationKind.MediaHealth,
      destination: MediaOperationDestination.Local,
      destinationDetail: null,
      label: mediaHealthOperationLabel(snapshot),
      assetId: null,
      resultAssetId: null,
      retryOfId: null,
      projectId: null,
      revisionId: null,
      snapshot: snapshot as unknown as Record<string, unknown>,
      settings: {},
      estimate: null,
      result: result as unknown as Record<string, unknown> | null,
      totalUnits: total === null ? null : String(total),
    });
  }

  /**
   * Assets an owner's durable scan covers: all of them, or those changed since `changedSince` and those
   * in the night's share (FL-1534).
   */
  countScanAssets(
    userId: string,
    changedSince?: string,
    slice?: { after: string | null; to: string | null },
  ): Promise<number> {
    return changedSince
      ? slice
        ? this.mediaHealthRepository.countScanAssets(userId, new Date(changedSince), slice)
        : this.mediaHealthRepository.countScanAssets(userId, new Date(changedSince))
      : this.mediaHealthRepository.countScanAssets(userId);
  }

  /**
   * One page of an owner's durable scan: the next assets in id order after `afterId`, each checked
   * exactly as the classic scan checks it. Safe to repeat: every write is an upsert keyed on the
   * asset and guarded by its update id.
   */
  async scanPage(
    snapshot: Extract<MediaHealthOperationSnapshot, { mode: 'scan' }>,
    afterId: string | null,
    limit: number,
  ): Promise<MediaHealthScanPage> {
    const assets = await this.mediaHealthRepository.getAssetPage({
      ownerId: snapshot.userId,
      afterId,
      limit,
      ...(snapshot.changedSince && { changedSince: new Date(snapshot.changedSince) }),
      ...(snapshot.changedSince && snapshot.slice && { slice: snapshot.slice }),
      ...(snapshot.assetIds && { assetIds: snapshot.assetIds }),
    });
    const config = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    const { checksumScan } = config.libraryCare;
    // FL-1586: a photo in the night's share whose record has not changed is only looked for when File checks'
    // damage check is on. That check reads and hashes every original at its own pace, and a file whose bytes
    // still match its checksum opens as it did, so reading it here as well read each original twice a night.
    const changedSince = snapshot.slice && snapshot.changedSince ? new Date(snapshot.changedSince) : undefined;
    const damageChecked = config.integrityChecks.checksumFiles.enabled;
    const page: MediaHealthScanPage = { checked: 0, missing: 0, corrupt: 0, lastId: afterId };
    // FL-1686: an original read and matched within the recheck period (by this scan or the damage check) is only
    // looked for. A changed record (faces, tags, an edit) does not mean changed bytes; a moved or replaced file has
    // a new path or checksum and is read again.
    const verified = await this.mediaHealthRepository.getRecentlyVerified(assets.map(({ id }) => id));
    const existsByIndex = await this.checkFilesExistBounded(assets, 16);
    const resolveBuffers = this.createResolveBuffers();
    let scanError: unknown;
    try {
      for (const [index, asset] of assets.entries()) {
        const onlyLookFor =
          verified.has(asset.id) || (damageChecked && !!changedSince && new Date(asset.updatedAt) <= changedSince);
        const found = await this.scanAsset(asset, snapshot.missingRunId, onlyLookFor ? null : snapshot.corruptRunId, {
          checksumScan,
          sourceExists: existsByIndex[index],
          resolveBuffers,
        });
        page.checked++;
        page.lastId = asset.id;
        if (found === 'missing') {
          page.missing++;
        } else if (found === 'corrupt') {
          page.corrupt++;
        }
      }
    } catch (error) {
      scanError = error;
      throw error;
    } finally {
      if (scanError !== undefined) {
        await this.flushResolveBuffers(resolveBuffers).catch((flushError) => {
          this.logger.warn(
            `Failed to flush buffered media health resolutions after scan error: ${getErrorMessage(flushError)}`,
          );
        });
      } else {
        await this.flushResolveBuffers(resolveBuffers);
      }
    }
    return page;
  }

  /** The scan's last step: supported media in library storage that no asset tracks is found, and sorted. */
  async restoreUntracked(userId: string): Promise<void> {
    await this.restoreUntrackedFiles(userId);
  }

  /** Record a durable scan's or search's state on its health runs, where the classic views read it. */
  async setRunState(
    snapshot: MediaHealthOperationSnapshot,
    state: MediaHealthRunState,
    counts: { checked: number; missing?: number; corrupt?: number; found?: number },
    error?: string | null,
  ): Promise<void> {
    const finished = ['completed', 'failed', 'cancelled'].includes(state);
    const base = {
      status: state,
      totalAssets: counts.checked,
      checkedAssets: counts.checked,
      error: error ?? null,
      ...(!finished && { finishedAt: null }),
    };
    const updates =
      snapshot.mode === 'scan'
        ? [
            this.mediaHealthRepository.finishRun(snapshot.missingRunId, { ...base, foundAssets: counts.missing ?? 0 }),
            this.mediaHealthRepository.finishRun(snapshot.corruptRunId, { ...base, foundAssets: counts.corrupt ?? 0 }),
          ]
        : [this.mediaHealthRepository.finishRun(snapshot.runId, { ...base, foundAssets: counts.found ?? 0 })];
    const settled = await Promise.allSettled(updates);
    for (const result of settled) {
      if (result.status === 'rejected') {
        this.logger.warn(`Failed to record Library Care run state: ${getErrorMessage(result.reason)}`);
      }
    }
  }

  /**
   * One bounded step of a durable search for originals. Returns a continuation while the directory
   * walk is incomplete; then the job carries on from it on the same or a later claim.
   */
  async locateStep(
    snapshot: Extract<MediaHealthOperationSnapshot, { mode: 'locate' }>,
    managedSearch: ManagedSearchProgress | null,
  ): Promise<MediaHealthLocateStep> {
    // Another account's findings and recovery locations are an administrator's, checked again now.
    const needsAdmin = snapshot.anyOwner || (snapshot.rootIds ?? []).some((id) => rootKindOf(id) === 'recovery');
    if (needsAdmin) {
      const user = await this.userRepository.get(snapshot.userId, {});
      if (!user?.isAdmin) {
        throw new ForbiddenException('This search is only available to an administrator');
      }
    }
    return this.locateFindings({
      runId: snapshot.runId,
      findingIds: snapshot.findingIds,
      ownerId: snapshot.anyOwner ? undefined : snapshot.userId,
      rootIds: snapshot.rootIds,
      managedSearch: managedSearch ?? undefined,
      // FL-1337: Look in a folder adds what it finds there to what other searches found elsewhere
      keepOtherCandidates: !!snapshot.lookIn,
    });
  }

  @OnJob({ name: JobName.MediaHealthScanMissing, queue: QueueName.MediaHealth })
  async handleMissingScan(job: JobOf<JobName.MediaHealthScanMissing>): Promise<JobStatus> {
    return this.handleMediaHealthScan(job);
  }

  /**
   * The classic queued search (kept for jobs queued before FL-69): library storage and every
   * external library, continued in a new queue job while the directory walk is incomplete. Library
   * Care now runs the same search as a durable job (`locateStep`).
   */
  @OnJob({ name: JobName.MediaHealthLocateMissing, queue: QueueName.MediaHealth })
  async handleLocateMissing(job: JobOf<JobName.MediaHealthLocateMissing>): Promise<JobStatus> {
    // FL-1337: the fixes waiting on their owner's shared search. They are claimed when the walk starts,
    // so a search asked for while this one walks covers only what opened since; the walk carries on with
    // the same findings. A claim names the search: the job that started it, which a retry of that step
    // reruns, so a retried step claims its own findings again and a failed search's are claimed by the
    // next. It is background work for single photos, so it records no run of its own and never stands in
    // for the owner's last check.
    const pending = !!job.pending && !!job.userId;
    if (pending && !job.ids && (await this.scheduledScanRunning(job.userId!))) {
      // FL-1534: the night's scan is still finding what is missing. Nothing is claimed; the search is asked
      // for again and walks storage once, for everything that scan found, when it is over.
      await this.jobRepository.queueOutsideRun([
        {
          name: JobName.MediaHealthLocateMissing,
          data: { userId: job.userId, pending: true, delay: SEARCH_AFTER_SCAN_DELAY_MS },
        },
      ]);
      return JobStatus.Skipped;
    }
    const searchId = pending ? (job.searchId ?? queueExecution.getStore()?.claim.id ?? randomUUID()) : undefined;
    const ids = job.ids ?? (pending ? await this.mediaHealthRepository.claimSearchPending(job.userId!, searchId!) : []);
    if (pending && ids.length === 0) {
      return JobStatus.Skipped;
    }
    let run = job.runId;
    if (!run && !pending) {
      const created = await this.mediaHealthRepository.createRun(MediaHealthCategory.Missing, job.userId);
      run = created.id;
    }
    try {
      const { checkedAssets, foundAssets, continuation } = await this.locateFindings({
        runId: run ?? null,
        findingIds: ids,
        ownerId: job.userId,
        rootIds: null,
        managedSearch: job.managedSearch,
      });

      if (run) {
        await this.mediaHealthRepository.finishRun(run, {
          status: continuation ? 'running' : 'completed',
          ...(continuation && { finishedAt: null }),
          totalAssets: checkedAssets,
          checkedAssets,
          foundAssets,
          error: continuation
            ? 'Managed media lookup incomplete: continuing in another batch; automatic relinking is disabled'
            : null,
        });
      }
      if (continuation) {
        await this.jobRepository.queue({
          name: JobName.MediaHealthLocateMissing,
          data: { ...job, ...(pending && { ids, searchId }), runId: run, managedSearch: continuation },
        });
      } else if (pending) {
        await this.feedSearchedFixes(ids, job.userId!);
      }
      return JobStatus.Success;
    } catch (error) {
      if (run) {
        await this.mediaHealthRepository.finishRun(run, { status: 'failed', error: getErrorMessage(error) });
      }
      throw error;
    }
  }

  /**
   * FL-1534: whether the account's scheduled scan is at work now. A scan somebody paused, or one that has
   * been going for longer than `SEARCH_WAITS_FOR_SCAN_MS`, is not waited for.
   * ponytail: a person's Try again during the scheduled scan waits for it too; tell the two apart on the
   * job if that wait is ever felt.
   */
  private async scheduledScanRunning(ownerId: string): Promise<boolean> {
    try {
      const active = await this.activeJob(ownerId);
      if (!active || active.status === MediaOperationStatus.Paused || active.pauseRequestedAt) {
        return false;
      }
      const snapshot = parseMediaHealthSnapshot(active.snapshot);
      const startedAt = new Date(active.createdAt as unknown as Date).getTime();
      return snapshot.mode === 'scan' && !!snapshot.scheduled && Date.now() - startedAt < SEARCH_WAITS_FOR_SCAN_MS;
    } catch {
      // nothing to wait for that this can read
      return false;
    }
  }

  /** The shared search is complete: each fix still waiting for it decides from what it found (FL-1337). */
  private async feedSearchedFixes(ids: string[], ownerId: string): Promise<void> {
    const waiting = (await this.mediaHealthRepository.getByIds(ids, ownerId)).filter(
      (finding) => isOpenFinding(finding) && !!(finding.evidence as Record<string, unknown> | null)?.searchPending,
    );
    if (waiting.length > 0) {
      // F8: outside any run, so a later search's feed for the same photo is never dropped as already done
      await this.jobRepository.queueOutsideRun(
        waiting.map((finding) => {
          const byPerson = (finding.evidence as Record<string, unknown> | null)?.searchByPerson === true;
          return {
            name: JobName.MediaHealthFixAsset as const,
            data: { id: finding.assetId, from: (byPerson ? 'person' : 'check') as 'person' | 'check', searched: true },
          };
        }),
      );
    }
  }

  /**
   * One bounded step of a search for the originals behind these findings.
   *
   * Missing originals are looked for by exact checksum in the chosen locations: library storage
   * (every account's, as before; another account's paths are described, never shown), the asset's
   * own external library, and — FL-69 — any recovery location an administrator chose. Confirmed
   * damage is looked for the same way, for a verified replacement. Every candidate records the
   * location it was found in, and once the walk is complete each exact match is decoded too, so the
   * review can show checksum and decode evidence separately. While the walk is incomplete nothing is
   * verified: candidates stay `candidate` and nothing can be relinked automatically.
   *
   * Safe to repeat: each finding's candidate list is replaced, never appended to.
   */
  private async locateFindings(input: {
    /** The run its missing findings are recorded against; null for the fixes' shared search (FL-1337). */
    runId: string | null;
    findingIds: string[];
    ownerId?: string;
    rootIds: string[] | null;
    managedSearch?: ManagedSearchProgress;
    /**
     * FL-1337: keep the candidates earlier searches found outside the locations this one walks, instead of
     * replacing the whole list (Look in a folder searches one folder).
     */
    keepOtherCandidates?: boolean;
  }): Promise<MediaHealthLocateStep> {
    const findings = await this.mediaHealthRepository.getByIds(input.findingIds, input.ownerId);
    const assets = await this.mediaHealthRepository.getAssets(
      findings.map(({ assetId }) => assetId),
      input.ownerId,
    );
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    const roots = await this.searchRoots();
    const selected = input.rootIds ? new Set(input.rootIds) : null;
    const searchManaged = !selected || selected.has(MANAGED_ROOT_ID);
    const recoveryPaths = roots
      .filter((root) => root.kind === 'recovery' && !!selected?.has(root.id))
      .flatMap((root) => root.paths);
    const isSearchedLibrary = (asset: MediaHealthAsset) =>
      !!asset.libraryId && (!selected || selected.has(libraryRootId(asset.libraryId)));

    const managedAssets = assets.filter(({ isExternal }) => !isExternal);
    // FL-1337: the folders an Immich import read from are searched too, for as long as they are mounted
    const managedPaths = searchManaged
      ? [...(roots.find(({ id }) => id === MANAGED_ROOT_ID)?.paths ?? []), ...(await this.mountedSourceRoots())]
      : [];
    // FL-69: recovery locations an administrator chose are walked after library storage. Read only.
    const startRoots = [...managedPaths, ...recoveryPaths];
    const { candidates: managedCandidates, continuation } =
      startRoots.length > 0 || input.managedSearch
        ? await this.locateManagedCandidates(managedAssets, input.managedSearch, startRoots)
        : { candidates: new Map<string, CandidateValidation[]>(), continuation: undefined };
    const truncated = !!continuation;
    let checkedAssets = 0;
    let foundAssets = 0;
    const checkedIds: string[] = [];
    // what this search walks: earlier candidates anywhere else are kept when asked to
    const walked = [
      ...managedPaths,
      ...recoveryPaths,
      ...roots.filter((root) => root.kind === 'library' && !!selected?.has(root.id)).flatMap((root) => root.paths),
    ];

    const externalCandidates = continuation
      ? new Map<string, CandidateValidation[]>()
      : await this.locateExternalCandidates(assets.filter((asset) => asset.isExternal && isSearchedLibrary(asset)));

    for (const finding of findings) {
      const asset = assetsById.get(finding.assetId);
      if (!asset) {
        continue;
      }
      const isMissing = finding.category === MediaHealthCategory.Missing;
      const isDamaged =
        finding.category === MediaHealthCategory.Corrupt && finding.status === MediaHealthStatus.CorruptConfirmed;
      if (
        (!isMissing && !isDamaged) ||
        (asset.isExternal && (continuation || !isMissing || !isSearchedLibrary(asset)))
      ) {
        continue;
      }
      checkedAssets++;
      checkedIds.push(finding.id);

      const found = asset.isExternal
        ? (externalCandidates.get(asset.id) ?? [])
        : (managedCandidates.get(asset.id) ?? []);
      const candidates = await Promise.all(
        found.map((candidate) => this.describeCandidate(candidate, asset, roots, truncated)),
      );
      if (candidates.some(({ status }) => status === MediaHealthStatus.Found)) {
        foundAssets++;
      }

      const fresh = candidates.map((candidate) => ({
        healthId: finding.id,
        candidatePath: candidate.evidence.path as string,
        status: candidate.status,
        visualMatchScore: candidate.score,
        evidence: candidate.evidence,
        resolution: candidate.resolution,
        checkedAt: new Date(),
      }));
      const freshPaths = new Set(fresh.map(({ candidatePath }) => candidatePath));
      const kept = input.keepOtherCandidates
        ? (await this.mediaHealthRepository.getCandidatesByHealthIds([finding.id]))
            .filter(
              ({ candidatePath }) =>
                !freshPaths.has(candidatePath) && walked.every((folder) => !isPathWithin(folder, candidatePath)),
            )
            .map(({ healthId, candidatePath, status, visualMatchScore, evidence, resolution, checkedAt }) => ({
              healthId,
              candidatePath,
              status,
              visualMatchScore,
              evidence,
              resolution,
              checkedAt,
            }))
        : [];
      await this.mediaHealthRepository.replaceCandidates(finding.id, [...kept, ...fresh]);

      const validCandidates = [...kept, ...fresh].filter(({ status }) => status === MediaHealthStatus.Found);
      // F7: only what this search found is written, onto the finding as it is now (the walk took a while): a
      // Keep, a dismissal, a put-back or a fix's state written meanwhile stays, and a closed finding is left as
      // it is. A new candidate list has new ids, so a choice made from the old list no longer applies.
      const result = {
        healthId: finding.id,
        assetId: asset.id,
        expectedUpdateId: asset.updateId,
        originalPath: asset.originalPath,
        evidence: {
          candidateCount: kept.length + fresh.length,
          validatedCandidateCount: validCandidates.length,
          searchTruncated: !asset.isExternal && truncated,
          ...(input.rootIds && { searchedRootIds: input.rootIds }),
        },
      };

      if (isDamaged) {
        // The damage itself is unchanged: keep its status and the time it was confirmed, which is
        // what the trash gate measures recency by.
        await this.mediaHealthRepository.recordSearchResult({ ...result, resolution: {} });
        continue;
      }

      const findingStatus =
        validCandidates.length > 0
          ? MediaHealthStatus.Found
          : kept.length + fresh.length > 0
            ? MediaHealthStatus.Candidate
            : MediaHealthStatus.Missing;

      await this.mediaHealthRepository.recordSearchResult({
        ...result,
        resolution: { autoRelinkable: validCandidates.length === 1 },
        found: {
          status: findingStatus,
          severity:
            findingStatus === MediaHealthStatus.Missing ? MediaHealthSeverity.Critical : MediaHealthSeverity.Warning,
          runId: input.runId,
        },
      });
    }

    return { checkedAssets, foundAssets, continuation, checkedIds };
  }

  /**
   * Add where a candidate was found and, once the search is complete, whether an exact match also
   * decodes. A checksum match is what proves identity; decoding is recorded separately because a
   * replacement for damage must do both, and unsupported formats are not failures.
   */
  private async describeCandidate(
    candidate: CandidateValidation,
    asset: MediaHealthAsset,
    roots: MediaHealthRoot[],
    truncated: boolean,
  ): Promise<CandidateValidation> {
    const candidatePath = candidate.evidence.path as string;
    const root = rootForPath(roots, candidatePath);
    const evidence: Record<string, unknown> = {
      ...candidate.evidence,
      ...(root && { rootId: root.id, rootKind: root.kind }),
    };

    if (!truncated && candidate.status === MediaHealthStatus.Found) {
      const decoded = await this.integrityService.validate({
        path: candidatePath,
        originalFileName: asset.originalFileName,
        type: asset.type,
        deep: true,
      });
      evidence.decodeValid = decoded.status === 'healthy' ? true : decoded.status === 'corrupt' ? false : null;
      evidence.decodeStatus = decoded.status;
      if (decoded.status === 'healthy') {
        evidence.sizeInBytes = decoded.sizeInBytes;
      }
    }

    return { ...candidate, evidence };
  }

  @OnJob({ name: JobName.MediaHealthScanCorrupt, queue: QueueName.MediaHealth })
  async handleCorruptScan(job: JobOf<JobName.MediaHealthScanCorrupt>): Promise<JobStatus> {
    let run = job.runId;
    if (!run) {
      const created = await this.mediaHealthRepository.createRun(MediaHealthCategory.Corrupt, job.userId);
      run = created.id;
    }
    let totalAssets = 0;
    let checkedAssets = 0;
    let foundAssets = 0;
    let encryptedAssets = 0;
    // Buffer healthy-asset resolutions and flush in batches. On large rescans
    // (millions of assets, mostly healthy) doing one UPDATE per asset inside
    // the streaming loop dominates the DB cost; batching collapses that.
    const RESOLVE_BATCH = 500;
    const resolveBuffer: MediaHealthAsset[] = [];
    const flushResolved = async () => {
      if (resolveBuffer.length === 0) {
        return;
      }
      await this.mediaHealthRepository.markResolvedForAssets([MediaHealthCategory.Corrupt], resolveBuffer);
      resolveBuffer.length = 0;
    };

    try {
      for await (const asset of this.mediaHealthRepository.streamAssets({
        assetIds: job.assetIds,
        ownerId: job.userId,
      })) {
        totalAssets++;
        if (await this.isEncryptedOriginal(asset)) {
          // FL-721 (spec §8.3): encrypted, not checked; never a finding and never resolved by this run
          encryptedAssets++;
          continue;
        }
        checkedAssets++;
        const checked = await this.validateReadableAssetIntegrity(asset);
        if (checked && 'busy' in checked) {
          // Not a verdict: leave this asset's findings as they are
          continue;
        }
        const result = checked;
        if (!result) {
          resolveBuffer.push(asset);
          if (resolveBuffer.length >= RESOLVE_BATCH) {
            await flushResolved();
          }
          continue;
        }

        if (result.status === MediaHealthStatus.Missing) {
          continue;
        }
        foundAssets++;
        await this.mediaHealthRepository.upsertFinding({
          runId: run,
          assetId: asset.id,
          expectedUpdateId: asset.updateId,
          category: MediaHealthCategory.Corrupt,
          status: result.status,
          severity:
            result.status === MediaHealthStatus.CorruptConfirmed
              ? MediaHealthSeverity.Critical
              : result.status === MediaHealthStatus.UnsupportedRaw
                ? MediaHealthSeverity.Info
                : MediaHealthSeverity.Warning,
          originalPath: asset.originalPath,
          originalFileName: asset.originalFileName,
          evidence: result.evidence,
          resolution: result.resolution,
          checkedAt: new Date(),
        });
      }

      await flushResolved();
      this.logEncrypted(encryptedAssets);

      await this.mediaHealthRepository.finishRun(run, {
        status: 'completed',
        totalAssets,
        checkedAssets,
        foundAssets,
      });
      return JobStatus.Success;
    } catch (error) {
      await flushResolved();
      await this.mediaHealthRepository.finishRun(run, { status: 'failed', error: getErrorMessage(error) });
      throw error;
    }
  }

  @OnJob({ name: JobName.MediaHealthDeleteCorrupt, queue: QueueName.MediaHealth })
  async handleDeleteCorrupt(job: JobOf<JobName.MediaHealthDeleteCorrupt>): Promise<JobStatus> {
    const findings = await this.mediaHealthRepository.getByIds(job.ids, job.userId);
    const assets = await this.mediaHealthRepository.getAssets(
      findings.map(({ assetId }) => assetId),
      job.userId,
    );
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    const assetIdsToTrash: string[] = [];

    for (const finding of findings) {
      const asset = assetsById.get(finding.assetId);
      if (!asset || finding.status !== MediaHealthStatus.TrashQueued) {
        continue;
      }
      if (await this.isEncryptedOriginal(asset)) {
        // FL-721 (spec §8.3): never trashed, however it was queued
        await this.releaseEncrypted(finding, asset);
        continue;
      }

      const result = await this.validateAssetIntegrity(asset);
      if (result && 'busy' in result) {
        // FL-1353: no verdict (busy, timed out): the finding stays exactly as it is
        continue;
      }
      if (result?.status === MediaHealthStatus.CorruptConfirmed) {
        if (await this.mediaHealthRepository.trashCorruptIfUnchanged({ healthId: finding.id, asset })) {
          assetIdsToTrash.push(finding.assetId);
        }
      } else {
        await this.mediaHealthRepository.upsertFinding({
          ...finding,
          expectedUpdateId: asset.updateId,
          runId: finding.runId,
          status: result?.status ?? MediaHealthStatus.Resolved,
          severity: result ? MediaHealthSeverity.Warning : MediaHealthSeverity.Info,
          evidence: result?.evidence ?? { reason: 'revalidation_passed' },
          resolution: result?.resolution ?? { trashSkipped: true },
          checkedAt: new Date(),
          resolvedAt: result ? null : new Date(),
        });
      }
    }

    if (assetIdsToTrash.length > 0) {
      await this.eventRepository.emit('AssetTrashAll', {
        assetIds: assetIdsToTrash,
        userId: job.userId,
      });
    }

    return JobStatus.Success;
  }

  private mapRun(run: MediaHealthRun): MediaHealthRunResponseDto {
    return {
      id: run.id,
      category: run.category,
      status: run.status,
      startedAt: asDateTimeString(run.startedAt),
      finishedAt: run.finishedAt ? asDateTimeString(run.finishedAt) : null,
      totalAssets: run.totalAssets,
      checkedAssets: run.checkedAssets,
      foundAssets: run.foundAssets,
      error: run.error,
    };
  }

  /**
   * The classic queued scan: an administrator's whole-library run from the job queues, or a job
   * queued before FL-69. Library Care runs the same per-asset checks as a durable job (`scanPage`).
   */
  private async handleMediaHealthScan(job: JobOf<JobName.MediaHealthScanMissing>): Promise<JobStatus> {
    const hasMissingRun = job.missingRunId || job.runId;
    const isLegacyMissingOnly = !job.missingRunId && !!job.runId && !job.corruptRunId;
    const includeCorrupt = !isLegacyMissingOnly;
    const [createdMissingRun, createdCorruptRun] = await Promise.all([
      hasMissingRun ? null : this.mediaHealthRepository.createRun(MediaHealthCategory.Missing, job.userId),
      includeCorrupt && !job.corruptRunId
        ? this.mediaHealthRepository.createRun(MediaHealthCategory.Corrupt, job.userId)
        : null,
    ]);
    const missingRunId = job.missingRunId ?? job.runId ?? createdMissingRun!.id;
    const corruptRunId = includeCorrupt ? (job.corruptRunId ?? createdCorruptRun!.id) : null;
    let checkedAssets = 0;
    let missingFoundAssets = 0;
    let corruptFoundAssets = 0;
    let encryptedAssets = 0;

    try {
      const { checksumScan } = await this.careSettings();
      const resolveBuffers = this.createResolveBuffers();
      const batch: MediaHealthAsset[] = [];
      const flushBatch = async () => {
        if (batch.length === 0) return;
        const pageAssets = batch.splice(0);
        const existsByIndex = await this.checkFilesExistBounded(pageAssets, 16);
        let batchError: unknown;
        try {
          for (const [index, asset] of pageAssets.entries()) {
            checkedAssets++;
            const found = await this.scanAsset(asset, missingRunId, corruptRunId, {
              checksumScan,
              sourceExists: existsByIndex[index],
              resolveBuffers,
            });
            switch (found) {
              case 'missing': {
                missingFoundAssets++;
                break;
              }
              case 'corrupt': {
                corruptFoundAssets++;
                break;
              }
              case 'encrypted': {
                encryptedAssets++;
                break;
              }
              case 'healthy':
              case 'busy': {
                break;
              }
            }
          }
        } catch (error) {
          batchError = error;
          throw error;
        } finally {
          if (batchError !== undefined) {
            await this.flushResolveBuffers(resolveBuffers).catch((flushError) => {
              this.logger.warn(
                `Failed to flush buffered media health resolutions after scan error: ${getErrorMessage(flushError)}`,
              );
            });
          } else {
            await this.flushResolveBuffers(resolveBuffers);
          }
        }
      };
      for await (const asset of this.mediaHealthRepository.streamAssets({
        assetIds: job.assetIds,
        ownerId: job.userId,
      })) {
        batch.push(asset);
        if (batch.length >= 500) {
          await flushBatch();
        }
      }
      await flushBatch();
      this.logEncrypted(encryptedAssets);

      if (job.userId) {
        await this.restoreUntrackedFiles(job.userId);
      }

      const finishCalls = [
        this.mediaHealthRepository.finishRun(missingRunId, {
          status: 'completed',
          totalAssets: checkedAssets,
          checkedAssets,
          foundAssets: missingFoundAssets,
        }),
      ];
      if (corruptRunId) {
        finishCalls.push(
          this.mediaHealthRepository.finishRun(corruptRunId, {
            status: 'completed',
            totalAssets: checkedAssets,
            // FL-721: an encrypted Locked original is "encrypted, not checked" for damage
            checkedAssets: checkedAssets - encryptedAssets,
            foundAssets: corruptFoundAssets,
          }),
        );
      }
      await Promise.all(finishCalls);
      return JobStatus.Success;
    } catch (error) {
      const update = { status: 'failed' as const, error: getErrorMessage(error) };
      const failCalls = [this.mediaHealthRepository.finishRun(missingRunId, update)];
      if (corruptRunId) {
        failCalls.push(this.mediaHealthRepository.finishRun(corruptRunId, update));
      }
      const settled = await Promise.allSettled(failCalls);
      for (const result of settled) {
        if (result.status === 'rejected') {
          this.logger.warn(`Failed to mark media health run as failed: ${getErrorMessage(result.reason)}`);
        }
      }
      throw error;
    }
  }

  private createResolveBuffers() {
    return {
      missingOnly: [] as MediaHealthAsset[],
      missingAndCorrupt: [] as MediaHealthAsset[],
    };
  }

  private async flushResolveBuffers(buffers: {
    missingOnly: MediaHealthAsset[];
    missingAndCorrupt: MediaHealthAsset[];
  }) {
    if (buffers.missingOnly.length > 0) {
      await this.mediaHealthRepository.markResolvedForAssets(
        [MediaHealthCategory.Missing],
        buffers.missingOnly.splice(0),
      );
    }
    if (buffers.missingAndCorrupt.length > 0) {
      await this.mediaHealthRepository.markResolvedForAssets(
        [MediaHealthCategory.Missing, MediaHealthCategory.Corrupt],
        buffers.missingAndCorrupt.splice(0),
      );
    }
  }

  private async checkFilesExistBounded(assets: MediaHealthAsset[], concurrency: number): Promise<boolean[]> {
    const results: boolean[] = Array.from({ length: assets.length }, () => false);
    if (assets.length === 0) return results;
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, assets.length) }, async () => {
      while (true) {
        const index = next++;
        if (index >= assets.length) return;
        results[index] = await this.storageRepository.checkFileExists(assets[index].originalPath, constants.R_OK);
      }
    });
    await Promise.all(workers);
    return results;
  }

  /**
   * Check one asset: is its original there, and — when damage is part of the run — does it read
   * back intact? Records a missing or damaged finding, or resolves the asset's open ones, and says
   * which it was. Unsupported RAW and suspected damage are recorded as themselves, never as
   * confirmed damage. Safe to repeat.
   */
  private async scanAsset(
    asset: MediaHealthAsset,
    missingRunId: string,
    corruptRunId: string | null,
    {
      checksumScan = true,
      sourceExists,
      resolveBuffers,
    }: {
      checksumScan?: boolean;
      sourceExists?: boolean;
      resolveBuffers?: { missingOnly: MediaHealthAsset[]; missingAndCorrupt: MediaHealthAsset[] };
    } = {},
  ): Promise<'missing' | 'corrupt' | 'healthy' | 'encrypted' | 'busy'> {
    const exists = sourceExists ?? (await this.storageRepository.checkFileExists(asset.originalPath, constants.R_OK));
    if (!exists) {
      if (!(await this.isDriveReachable(asset))) {
        return 'busy';
      }
      await this.recordFileProblem(asset, {
        runId: missingRunId,
        category: MediaHealthCategory.Missing,
        status: MediaHealthStatus.Missing,
        severity: MediaHealthSeverity.Critical,
        evidence: { reason: 'source_file_missing_or_unreadable' },
        resolution: { autoRelinkable: !!asset.isExternal && !!asset.libraryId },
      });
      return 'missing';
    }

    if (!corruptRunId) {
      if (resolveBuffers) {
        resolveBuffers.missingOnly.push(asset);
      } else {
        await this.mediaHealthRepository.markResolvedForAssets([MediaHealthCategory.Missing], [asset]);
      }
      return 'healthy';
    }
    if (await this.isEncryptedOriginal(asset)) {
      // FL-721 (spec §8.3): it is there, so not missing; encrypted, so not checked for damage
      if (resolveBuffers) {
        resolveBuffers.missingOnly.push(asset);
      } else {
        await this.mediaHealthRepository.markResolvedForAssets([MediaHealthCategory.Missing], [asset]);
      }
      return 'encrypted';
    }
    // "Verify original checksums" off: the scan still reads and decodes every original, but no longer
    // proves it is the recorded file. Repairs and the trash always verify, whatever this says.
    const result = await this.validateReadableAssetIntegrity(asset, {
      verifyChecksum: checksumScan,
      inTurn: true,
    });
    if (result && 'busy' in result) {
      // Not a verdict: leave every finding for this asset exactly as it is until the next run
      return 'busy';
    }
    if (!result) {
      if (resolveBuffers) {
        resolveBuffers.missingAndCorrupt.push(asset);
      } else {
        await this.mediaHealthRepository.markResolvedForAssets(
          [MediaHealthCategory.Missing, MediaHealthCategory.Corrupt],
          [asset],
        );
      }
      return 'healthy';
    }
    if (result.status === MediaHealthStatus.Missing) {
      if (!(await this.isDriveReachable(asset))) {
        return 'busy';
      }
      await this.recordFileProblem(asset, {
        runId: missingRunId,
        category: MediaHealthCategory.Missing,
        status: MediaHealthStatus.Missing,
        severity: MediaHealthSeverity.Critical,
        evidence: result.evidence,
        resolution: result.resolution,
      });
      return 'missing';
    }
    if (resolveBuffers) {
      resolveBuffers.missingOnly.push(asset);
    } else {
      await this.mediaHealthRepository.markResolvedForAssets([MediaHealthCategory.Missing], [asset]);
    }

    await this.recordFileProblem(
      asset,
      {
        runId: corruptRunId,
        category: MediaHealthCategory.Corrupt,
        status: result.status,
        severity:
          result.status === MediaHealthStatus.CorruptConfirmed
            ? MediaHealthSeverity.Critical
            : result.status === MediaHealthStatus.UnsupportedRaw
              ? MediaHealthSeverity.Info
              : MediaHealthSeverity.Warning,
        evidence: result.evidence,
        resolution: result.resolution,
      },
      // the decoder's own words only (F1): a reason such as a checksum mismatch is not something it said
      result.message,
    );
    return 'corrupt';
  }

  /** The folders an Immich import read its photos from. */
  private async sourceRoots(): Promise<string[]> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.FileFixSourceRoots);
    return (Array.isArray(stored) ? stored : []).filter((folder): folder is string => typeof folder === 'string');
  }

  /** The folders an Immich import read its photos from, while each is there to be read (an unplugged one is left out). */
  private async mountedSourceRoots(): Promise<string[]> {
    const mounted: string[] = [];
    for (const folder of await this.sourceRoots()) {
      if ((await pathState(this.storageRepository, folder)) === 'present') {
        mounted.push(folder);
      }
    }
    return mounted;
  }

  /** Whether the drive the original lives on can be reached; on an unplugged one every file looks lost. */
  private isDriveReachable(asset: Pick<MediaHealthAsset, 'originalPath'>): Promise<boolean> {
    return this.canReach(asset.originalPath);
  }

  /**
   * Record what a file check found and, when it is a new problem, hand it to the fix (FL-1337). A new problem
   * is one of a category that was not open (F6): none yet, or one that comes back after it was resolved or
   * dismissed. It gets the step that found it, written with the finding, and a first finding also the first
   * line of its history from what the photo row knows. A change of status within an open problem (missing to
   * found, suspected to confirmed damage) is the same problem: refreshed, with no step, nothing queued and
   * how the fix left it kept. Every problem a check records is handed over, including a file it can't decode
   * (F5), which the fix leaves as it is, and a suspected one, which the fix looks at again.
   */
  private async recordFileProblem(
    asset: MediaHealthAsset,
    problem: Pick<UpsertMediaHealthFinding, 'runId' | 'category' | 'status' | 'severity' | 'evidence' | 'resolution'>,
    message?: string,
  ): Promise<void> {
    const existing = ((await this.mediaHealthRepository.getFindingsForAsset(asset.id)) ?? []).find(
      ({ category }) => category === problem.category,
    );
    const isNew = !existing || !isOpenFinding(existing);
    // An open problem nobody has handled yet (an import wrote it, or it predates the fix) is handed over once;
    // handling gives it a fix state, or a search waiting for its next try, and it is not handed over again.
    const evidence = (existing?.evidence ?? {}) as Record<string, unknown>;
    const unhandled = !isNew && evidence.fixState === undefined && evidence.searchPending === undefined;
    const hands = isNew || unhandled;
    const steps: FindingStep[] = [];
    if (!existing) {
      // only what the row knows: it carries no upload device or import origin, and nothing records a move
      steps.push({ step: 'added', outcome: 'info', at: asset.createdAt });
    }
    // What the check found starts the story, but not "won't open" for a file that is only not the one
    // Frameleaf stored (it may open), nor for one it can't decode: the fix says what it found about those.
    const says =
      problem.category === MediaHealthCategory.Missing
        ? 'not-on-drive'
        : problem.status !== MediaHealthStatus.UnsupportedRaw && problem.evidence?.reason !== 'expected_mismatch'
          ? 'wont-open'
          : undefined;
    if (isNew && says) {
      steps.push({
        step: says,
        outcome: 'failed',
        facts: folderFacts(await this.ownerFolders(asset), asset.originalPath),
      });
    }
    const finding = await this.mediaHealthRepository.upsertFinding({
      ...problem,
      assetId: asset.id,
      expectedUpdateId: asset.updateId,
      originalPath: asset.originalPath,
      originalFileName: asset.originalFileName,
      checkedAt: new Date(),
      steps,
    });
    if (finding && hands) {
      await this.jobRepository.queue({
        name: JobName.MediaHealthFixAsset,
        data: { id: asset.id, from: 'check', ...(message && { message }) },
      });
    }
  }

  /** FL-1353: "could not check" is never a suspect; every caller leaves things as they are on a busy check. */
  private validateAssetIntegrity(asset: MediaHealthAsset): Promise<CandidateValidation | BusyValidation | null> {
    return this.validateReadableAssetIntegrity(asset);
  }

  /**
   * FL-721 (spec §8.3): the original is a sealed Locked file (it starts with `FLLK`). Its bytes are
   * ciphertext, so no decode or checksum here can speak for it: it is never marked damaged, moved to
   * the trash or repaired. Its GCM tags prove it intact when it is opened.
   */
  private isEncryptedOriginal(asset: Pick<MediaHealthAsset, 'originalPath'>): Promise<boolean> {
    return isLockedPath(asset.originalPath);
  }

  /**
   * FL-1364: a file Library care kept of the photo is sealed with it while it is Locked and encrypted, and
   * opened again when it leaves (the Locked file registry lists it). One that is still sealed (it was on a
   * drive that was away while the photo left Locked) is ciphertext: never downloaded or put back by Undo.
   * Strict (`lockedPathState`): one that is there but can't be read may be sealed, and counts as sealed.
   */
  private async keptFileSealed(ownerId: string, paths: string[]): Promise<boolean> {
    for (const kept of paths) {
      const state = await lockedPathState(kept);
      if (state === 'sealed' || state === 'unreadable') {
        await this.queueKeptFileRetry(ownerId);
        return true;
      }
    }
    return false;
  }

  /** FL-1364: the owner's Locked sweep opens a kept file still sealed as soon as their key is loaded. */
  private async queueKeptFileRetry(ownerId: string) {
    try {
      await this.jobRepository.queue({ name: JobName.LockedSweep, data: { userId: ownerId } });
    } catch (error) {
      this.logger.warn(`Could not queue a Locked sweep: ${getErrorMessage(error)}`);
    }
  }

  /** A damage finding on an encrypted original leaves the trash queue: kept, and why. */
  private async releaseEncrypted(finding: MediaHealthFinding, asset: MediaHealthAsset): Promise<MediaHealthStatus> {
    await this.mediaHealthRepository.upsertFinding({
      ...finding,
      expectedUpdateId: asset.updateId,
      runId: finding.runId,
      status: MediaHealthStatus.Resolved,
      severity: MediaHealthSeverity.Info,
      evidence: { reason: 'locked_encrypted' },
      resolution: { trashSkipped: true },
      checkedAt: new Date(),
      resolvedAt: new Date(),
    });
    return MediaHealthStatus.Resolved;
  }

  private logEncrypted(count: number) {
    if (count > 0) {
      this.logger.log(`${count} encrypted Locked original(s) were not checked for damage`);
    }
  }

  /**
   * The files in the account's own folders that no library lists. FL-2458: this only finds them; they are sorted
   * by `FoundFilesService`, by the same rules as the files the untracked-file check finds.
   */
  private async restoreUntrackedFiles(userId: string): Promise<void> {
    const user = await this.userRepository.get(userId, {});
    if (!user) {
      return;
    }

    const pathsToCrawl = [
      StorageCore.getFolderLocation(StorageFolder.Upload, user.id),
      StorageCore.getLibraryFolder(user),
    ];
    for await (const batch of this.storageRepository.walk({
      pathsToCrawl,
      exclusionPatterns: [],
      includeHidden: false,
      take: 500,
    })) {
      const mediaPaths = batch.filter((candidatePath) => mimeTypes.isAsset(candidatePath));
      const tracked = await this.mediaHealthRepository.getTrackedPaths(mediaPaths);
      const paths = mediaPaths.filter((candidatePath) => !tracked.has(candidatePath));
      if (paths.length > 0) {
        await this.eventRepository.emit('IntegrityUntrackedFound', { paths, placed: [], fullScan: true });
      }
    }
  }

  /**
   * What an untracked media file is, once its contents have been read (FL-1532): the original of a photo
   * that went missing (it goes back under that photo), a copy of a photo the library already has (left where
   * it is), or a photo `owner`'s library does not have (added to it). A file in a folder no account owns is
   * never added: without a match it is `no-owner`. `importedBytes` is what this pass already added for `owner`.
   *
   * FL-2458: the missing photo may be any account's, `owner`'s first. The contents of a Locked photo, any
   * account's, are always left where they are: its owner decides. The original of a damaged or repaired photo is
   * a spare copy too, and a copy of it takes that photo's place (`offerGoodCopy`).
   *
   * FL-1537: `ignoreQuota` adds over the account's storage limit (an administrator said so, once);
   * `checkOpens` decodes a file before it becomes a new photo, and one that does not decode is `wont-open`.
   * FL-2458: `matchOnly` compares the file with the photos there are and never adds it: `no-match` then.
   * `compareOnly` says whose photo the file is and does nothing else: a photo it would go to counts as one it is a
   * copy of (`spare`), and a file that would become a new photo is `no-match`.
   * `remembered`: the digests are of an earlier read, so the file is read again before it goes back under a photo.
   * `byPerson`: a person asked for this file, so it may be one they permanently deleted, or go back under a photo
   * they took a found file out of.
   * `wasDeleted`: the file is recorded as `was-deleted` already, and stays that when no photo needs it.
   * `onBack` records that the file went back under a photo, in the same transaction, for its Undo. When it answers
   * false (a person decided about the file meanwhile) the file does not go back.
   */
  async placeUntrackedFile(
    owner: { id: string; quotaSizeInBytes: number | null; quotaUsageInBytes: number } | null,
    candidatePath: string,
    mtime: Date,
    digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>,
    importedBytes = 0,
    options: {
      ignoreQuota?: boolean;
      checkOpens?: boolean;
      matchOnly?: boolean;
      compareOnly?: boolean;
      remembered?: boolean;
      byPerson?: boolean;
      wasDeleted?: boolean;
      onBack?: RecordBack;
    } = {},
  ): Promise<UntrackedPlacement> {
    const checksums = [digests.sha1, digests.sha256];
    const found = await this.assetRepository.getByChecksumsForAnyOwner(checksums);
    const own = found.filter(({ ownerId }) => ownerId === owner?.id);
    const matches = [...own, ...found.filter(({ ownerId }) => ownerId !== owner?.id)];
    const spare = (match: Pick<ChecksumMatch, 'id' | 'ownerId'>): UntrackedPlacement => ({
      outcome: 'spare',
      assetId: match.id,
      ...(match.ownerId !== owner?.id && { ownerId: match.ownerId }),
    });

    const locked = matches.find(({ isLocked }) => isLocked);
    if (locked) {
      return spare(locked);
    }
    // FL-2458: another check or fix put this very file back under a photo meanwhile
    const used = matches.find(({ originalPath }) => originalPath === candidatePath);
    if (used) {
      return spare(used);
    }
    // The photo whose original went missing (an interrupted storage move, typically): this file is that
    // original, so it goes back under the photo instead of being skipped.
    const { back, held, changed } = await this.restoreLostOriginalFrom(candidatePath, matches, digests, options);
    if (changed) {
      return { outcome: 'no-match' };
    }
    if (back) {
      if (options.compareOnly) {
        return spare(back);
      }
      return backUnder(back);
    }
    const offered = await this.offerGoodCopy(candidatePath, matches, owner?.id ?? null, digests, options);
    if (offered) {
      return spare({ id: offered.assetId, ownerId: offered.ownerId });
    }
    // a photo whose drive cannot be reached may be missing or not, and one a person undid still needs its original:
    // nothing is added until that is settled
    const copied = own[0] ?? held ?? (owner && !options.matchOnly ? undefined : matches[0]);
    if (copied) {
      return spare(copied);
    }
    if (!owner && options.matchOnly) {
      return { outcome: 'no-match' };
    }
    if (!owner) {
      // FL-2458: a photo that was deleted while it was Locked stays its account's to see
      const deletedBy = await this.assetRepository.getLockedDeletionOwner(checksums);
      return deletedBy ? { outcome: 'was-deleted', ownerId: deletedBy } : { outcome: 'no-owner' };
    }
    if (await this.forkSchemaRepository.hasAssetChecksum(owner.id, digests.sha1, digests.sha256)) {
      return { outcome: 'spare' };
    }
    if (options.matchOnly) {
      return { outcome: 'no-match' };
    }
    const everDeleted = new Date(0);
    if (
      !options.byPerson &&
      (options.wasDeleted || (await this.assetRepository.getUploadSkipped(owner.id, checksums, everDeleted)).length > 0)
    ) {
      return { outcome: 'was-deleted' };
    }
    if (options.compareOnly) {
      return { outcome: 'no-match' };
    }
    if (
      !options.ignoreQuota &&
      owner.quotaSizeInBytes !== null &&
      owner.quotaUsageInBytes + importedBytes + digests.sizeInBytes > owner.quotaSizeInBytes
    ) {
      return { outcome: 'over-limit' };
    }
    if (options.checkOpens) {
      // ponytail: this reads the file a second time (the decode check hashes too). Only a file about to
      // become a new photo pays it; share the first read if adding many new photos gets slow.
      const opens = await this.integrityService.validate({
        path: candidatePath,
        originalFileName: path.basename(candidatePath),
        type: mimeTypes.assetType(candidatePath),
        deep: true,
      });
      // only a decoder's verdict counts: a busy or timed-out check says nothing about the file;
      // a non-RAW file that no decoder accepts (such as a text file named .jpg) waits as wont-open
      if (
        opens.status === 'corrupt' ||
        (opens.status === 'unsupported' &&
          opens.reason !== 'raw_decode_unsupported' &&
          !mimeTypes.isCinemaRaw(candidatePath))
      ) {
        return { outcome: 'wont-open' };
      }
    }

    return this.createRecoveredAsset(owner, candidatePath, mtime, digests, everDeleted);
  }

  /**
   * FL-2466: add one file that was Left Alone directly to its owner's library as a new photo, skipping
   * matching with missing or damaged photos. Refused when the file changed, is Locked, is already a photo's
   * file, has the same contents as a photo in that library, won't open, or exceeds storage quota.
   */
  async addUntrackedFile(
    owner: { id: string; quotaSizeInBytes: number | null; quotaUsageInBytes: number },
    candidatePath: string,
    mtime: Date,
    digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>,
  ): Promise<
    | { outcome: 'added'; assetId: string }
    | { outcome: 'changed' | 'locked' | 'already-tracked' | 'duplicate' | 'wont-open' | 'over-limit' }
  > {
    const checksums = [digests.sha1, digests.sha256];
    const [matches, repaired, tracked] = await Promise.all([
      this.assetRepository.getByChecksumsForAnyOwner(checksums),
      this.assetRepository.getRepairedByOriginalForAnyOwner(checksums),
      this.mediaHealthRepository.getTrackedPaths([candidatePath]),
    ]);
    if (matches.some(({ isLocked }) => isLocked) || repaired.some(({ isLocked }) => isLocked)) {
      return { outcome: 'locked' };
    }
    if (tracked.has(candidatePath) || matches.some(({ originalPath }) => originalPath === candidatePath)) {
      return { outcome: 'already-tracked' };
    }
    if (
      matches.some(({ ownerId }) => ownerId === owner.id) ||
      (await this.forkSchemaRepository.hasAssetChecksum(owner.id, digests.sha1, digests.sha256))
    ) {
      return { outcome: 'duplicate' };
    }
    if (
      !(await verifyStoredCopy(this.storageRepository, this.cryptoRepository, candidatePath, {
        checksum: digests.sha256,
        sizeInBytes: digests.sizeInBytes,
      }))
    ) {
      return { outcome: 'changed' };
    }
    if (owner.quotaSizeInBytes !== null && owner.quotaUsageInBytes + digests.sizeInBytes > owner.quotaSizeInBytes) {
      return { outcome: 'over-limit' };
    }
    const opens = await this.integrityService.validate({
      path: candidatePath,
      originalFileName: path.basename(candidatePath),
      type: mimeTypes.assetType(candidatePath),
      deep: true,
    });
    if (opens.status === 'corrupt') {
      return { outcome: 'wont-open' };
    }
    const created = await this.createRecoveredAsset(owner, candidatePath, mtime, digests, new Date(0));
    return created.outcome === 'added' ? created : { outcome: 'duplicate' };
  }

  private async createRecoveredAsset(
    owner: { id: string },
    candidatePath: string,
    mtime: Date,
    digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>,
    everDeleted: Date,
  ): Promise<{ outcome: 'added'; assetId: string } | { outcome: 'spare' }> {
    let asset: Awaited<ReturnType<AssetRepository['create']>> | undefined;
    try {
      asset = await this.assetRepository.create(
        {
          ownerId: owner.id,
          libraryId: null,
          checksum: digests.sha256,
          checksumAlgorithm: ChecksumAlgorithm.sha256File,
          originalPath: path.normalize(candidatePath),
          fileCreatedAt: mtime,
          fileModifiedAt: mtime,
          localDateTime: mtime,
          type: mimeTypes.assetType(candidatePath),
          isFavorite: false,
          duration: null,
          visibility: AssetVisibility.Timeline,
          livePhotoVideoId: null,
          originalFileName: path.basename(candidatePath),
        },
        undefined,
        undefined,
        'recovered',
      );
      await this.assetRepository.upsertExif({
        exif: { assetId: asset.id, fileSizeInByte: digests.sizeInBytes },
        lockedPropertiesBehavior: 'override',
      });
      await this.physicalFileRepository.ensureOriginalPhysicalFile(asset.id);
      await this.forkSchemaRepository.recordAssetChecksums({
        assetId: asset.id,
        ...digests,
        path: candidatePath,
        source: 'recovery',
      });
      await this.jobRepository.queue({
        name: JobName.AssetExtractMetadata,
        data: { id: asset.id, source: 'upload' },
      });
      await this.eventRepository.emit('AssetCreate', {
        asset,
        file: {
          uuid: asset.id,
          checksum: digests.sha256,
          legacyChecksum: digests.sha1,
          originalPath: candidatePath,
          originalName: path.basename(candidatePath),
          size: digests.sizeInBytes,
        },
      });
      return { outcome: 'added', assetId: asset.id };
    } catch (error) {
      if (asset) {
        await this.assetRepository.remove({ id: asset.id });
        // removing it is recorded as a deletion, but no person deleted it: the next check adds it
        await this.assetRepository.allowUploadSkips(owner.id, [digests.sha256], everDeleted, { includeLocked: true });
      }
      if (!isAssetChecksumConstraint(error)) {
        throw error;
      }
      // another upload of the same photo won the race: the library has it now
      return { outcome: 'spare' };
    }
  }

  /**
   * The untracked file as it is before it is read: a regular file that nothing has written to for a
   * while, with what identifies it (so the read can be checked against it afterwards) and its
   * modification time. Null for anything else: a file still being written, a non-file, or one that is
   * gone already.
   */
  async settledUntrackedFile(candidatePath: string): Promise<{ key: string; size: number; mtime: Date } | null> {
    let stat: Awaited<ReturnType<StorageRepository['stat']>>;
    try {
      stat = await this.storageRepository.stat(candidatePath);
    } catch (error) {
      this.logger.warn(`Skipping missing recovered file ${candidatePath}: ${getErrorMessage(error)}`);
      return null;
    }
    if (!stat.isFile()) {
      return null;
    }
    if (Date.now() - stat.mtimeMs < UNTRACKED_FILE_SETTLE_MS) {
      this.logger.debug(`Skipping recovered file ${candidatePath}: it was written moments ago and may still be`);
      return null;
    }
    const identity = await fileIdentity(this.storageRepository, candidatePath);
    return identity ? { ...identity, mtime: stat.mtime } : null;
  }

  /**
   * Puts the file back under the first of `matches` whose own file is missing. A photo whose drive cannot be
   * reached is not taken for missing, and one a person took a found file out of, or keeps as it is, gets one only
   * when a person asks (`byPerson`); the first of those is `held`. With `compareOnly` nothing is put back.
   * A `remembered` file is proven by its bytes first; when it, or the photo, is not what it was, it is `changed`.
   */
  private async restoreLostOriginalFrom(
    candidatePath: string,
    matches: ChecksumMatch[],
    digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>,
    options: { byPerson?: boolean; compareOnly?: boolean; remembered?: boolean; onBack?: RecordBack },
  ): Promise<{ back?: ChecksumMatch; held?: ChecksumMatch; changed?: boolean }> {
    let held: ChecksumMatch | undefined;
    for (const asset of matches) {
      if (
        asset.deletedAt ||
        asset.libraryId ||
        asset.isExternal ||
        (await this.storageRepository.checkFileExists(asset.originalPath))
      ) {
        continue;
      }
      if (
        !(await this.canReach(asset.originalPath)) ||
        (!options.byPerson && (await this.isPutBackDeclined(asset.id)))
      ) {
        held ??= asset;
        continue;
      }
      if (options.compareOnly) {
        return { back: asset };
      }
      if (
        options.remembered &&
        // reading the file can take minutes, so the photo and the file's use are looked at again after it
        !(
          (await verifyStoredCopy(this.storageRepository, this.cryptoRepository, candidatePath, {
            checksum: digests.sha256,
            sizeInBytes: digests.sizeInBytes,
          })) &&
          !(await this.mediaHealthRepository.getTrackedPaths([candidatePath])).has(candidatePath) &&
          (await this.isStillMissing(asset, digests, !!options.byPerson))
        )
      ) {
        return { changed: true };
      }
      try {
        // together: without what its Undo goes by the photo is not put back
        const restored = await this.foundFileRepository.transaction(async (trx) => {
          const done = await this.physicalFileRepository.restoreLostOriginal(
            {
              assetId: asset.id,
              expectedOriginalPath: asset.originalPath,
              originalPath: candidatePath,
              ...digests,
              reason: 'restored_from_untracked_file',
              respectDeclined: !options.byPerson,
              finding: {
                evidence: { fixState: 'found-again' satisfies FixState },
                steps: [
                  putBackStep(
                    { foundOnDrive: true },
                    {
                      kind: 'relink',
                      previousPath: asset.originalPath,
                      originalPath: candidatePath,
                      checksum: asset.checksum.toString('hex'),
                    },
                  ),
                ],
              },
            },
            trx,
          );
          if (done && options.onBack && !(await options.onBack(backUnder(asset), trx))) {
            throw new BackNotRecorded();
          }
          return done;
        });
        if (!restored) {
          continue;
        }
      } catch (error) {
        if (error instanceof BackNotRecorded) {
          return { changed: true };
        }
        throw error;
      }
      await this.queueRelinkJobs(asset.id);
      return { back: asset };
    }
    return { held };
  }

  /** FL-2458: whether a person undid putting this missing photo's original back, or chose to keep it as it is. */
  async isPutBackDeclined(assetId: string): Promise<boolean> {
    if (await this.foundFileRepository.isPutBackUndone(assetId)) {
      return true;
    }
    const missing = (await this.mediaHealthRepository.getFindingsForAsset(assetId)).find(
      ({ category }) => category === MediaHealthCategory.Missing,
    );
    return !!missing && (await this.isLeftByPerson(missing));
  }

  /**
   * FL-2458: the found file is the original of photos that are damaged, or that Library care repaired: a copy of it
   * takes the place of each one's file, by the same job as an upload's (`handlePutBackUpload`), which keeps the
   * damaged file and the found one, and records Undo. Returns the photo the file is a copy of, `ownerId`'s own
   * first, also when only another account's needs the copy; in a folder no account uses, any of them. A repaired photo no longer has the original's checksum,
   * so a Locked one, or `ownerId`'s own in the Trash, is answered with nothing queued for it: its original would be
   * added as a new photo. With `compareOnly` nothing is queued at all.
   */
  private async offerGoodCopy(
    path: string,
    matches: ChecksumMatch[],
    ownerId: string | null,
    digests: FileDigests,
    options: { compareOnly?: boolean },
  ): Promise<{ assetId: string; ownerId: string } | undefined> {
    const repaired = await this.assetRepository.getRepairedByOriginalForAnyOwner([digests.sha1, digests.sha256]);
    const locked = repaired.find(({ isLocked }) => isLocked);
    if (locked) {
      return { assetId: locked.id, ownerId: locked.ownerId };
    }
    const wanting: Array<{ id: string; ownerId: string }> = [];
    for (const asset of matches) {
      if (asset.deletedAt || asset.libraryId || asset.isExternal) {
        continue;
      }
      const damage = (await this.mediaHealthRepository.getFindingsForAsset(asset.id)).find((finding) =>
        wantsOriginal(finding),
      );
      if (damage && !(await this.isLeftByPerson(damage)) && (await this.canReach(asset.originalPath))) {
        wanting.push(asset);
      }
    }
    // An account holds the same contents once, so where it has them as another photo they can't take a repair's place.
    // Whether a repaired photo can take them now (its drive, a person's Undo) is the job's to see.
    const hasContents = (id: string) => matches.some((match) => match.ownerId === id && !match.libraryId);
    wanting.push(...repaired.filter((photo) => !photo.deletedAt && !hasContents(photo.ownerId)));
    wanting.sort((a, b) => Number(b.ownerId === ownerId) - Number(a.ownerId === ownerId));
    for (const { id } of options.compareOnly ? [] : wanting) {
      await this.jobRepository.queue({ name: JobName.MediaHealthPutBackUpload, data: { id, path, keepSource: true } });
    }
    const answer =
      [...wanting, ...matches, ...repaired].find((photo) => !ownerId || photo.ownerId === ownerId) ?? wanting[0];
    return answer && { assetId: answer.id, ownerId: answer.ownerId };
  }

  private async validateReadableAssetIntegrity(
    asset: MediaHealthAsset,
    // `inTurn`: a scan waits for its turn to read. Skipping an original because imports were reading would leave it
    // unchecked in a scan that says it finished.
    { verifyChecksum = true, inTurn = false }: { verifyChecksum?: boolean; inTurn?: boolean } = {},
  ): Promise<CandidateValidation | BusyValidation | null> {
    const input = {
      path: asset.originalPath,
      originalFileName: asset.originalFileName,
      type: asset.type,
      expected: verifyChecksum ? expectedDigest(asset) : undefined,
      deep: true,
    };
    const result = await (inTurn
      ? validateInTurn(this.integrityService, input)
      : this.integrityService.validate(input));
    if (result.status === 'healthy') {
      await this.recordContentDigests(asset, result);
      if (verifyChecksum && expectedDigest(asset)) {
        // FL-1686: proved against its checksum, so neither this scan nor the damage check reads it again for a while
        await this.mediaHealthRepository.recordVerified(asset, hex(result.sha256));
      }
      return null;
    }
    if (result.status === 'encrypted') {
      // FL-721: sealed since the caller looked; never damage (the callers skip it before this)
      return null;
    }
    const candidate: CandidateValidation = {
      status:
        result.status === 'missing' || result.status === 'unreadable'
          ? MediaHealthStatus.Missing
          : result.status === 'corrupt'
            ? MediaHealthStatus.CorruptConfirmed
            : result.status === 'unsupported'
              ? MediaHealthStatus.UnsupportedRaw
              : MediaHealthStatus.CorruptSuspect,
      score: null,
      evidence: { reason: result.reason, validationStatus: result.status },
      resolution: { reuploadRecommended: result.status === 'corrupt' },
      ...('message' in result && result.message && { message: result.message }),
    };
    // Busy, timed out, out of resources or still being written: not a verdict on the file. The scan skips
    // the asset this run. Other transient reasons (an unknown decoder error, a damaged RAW) stay suspects.
    const busy = result.status === 'timeout' || (result.status === 'transient' && BUSY_REASONS.has(result.reason));
    return busy ? { busy: true, candidate } : candidate;
  }

  /**
   * FL-69: an original whose own checksum is a path checksum (an external library's) records nothing
   * a copy could be proven against. While it is present and reads back intact, keep the digests of the
   * bytes just read, so a search can find it by content once it has moved. Only Library Care's copy
   * verification reads them (see `recordExternalScanChecksums`). A failed write never changes the scan.
   */
  private async recordContentDigests(
    asset: MediaHealthAsset,
    digests: { sha1?: Buffer; sha256?: Buffer; sizeInBytes?: number },
  ): Promise<void> {
    if (
      asset.checksumAlgorithm !== ChecksumAlgorithm.sha1Path ||
      !digests.sha1 ||
      !digests.sha256 ||
      digests.sizeInBytes === undefined
    ) {
      return;
    }
    try {
      await this.forkSchemaRepository.recordExternalScanChecksums({
        assetId: asset.id,
        sha1: digests.sha1,
        sha256: digests.sha256,
        sizeInBytes: digests.sizeInBytes,
        path: asset.originalPath,
      });
    } catch (error) {
      this.logger.warn(`Could not record the checksums of ${asset.originalPath}: ${getErrorMessage(error)}`);
    }
  }

  /**
   * FL-1534: what is already known of these files' contents, without reading any of them.
   *
   * A file that is a photo's original is known by the digests that photo's record holds; any other file by
   * the digests remembered from the one time it was read, for as long as it keeps the size and modified
   * time it had then. A path missing from the answer has to be read; one that maps to null is left out of
   * the search: its record is of other bytes than the file holds now, it could not be read before, or a
   * person undid what was done with it or chose to leave it.
   */
  private async knownDigests(files: FileOnDisk[]): Promise<Map<string, KnownDigests | null>> {
    const known = new Map<string, KnownDigests | null>();
    if (files.length === 0) {
      return known;
    }
    const byPath = new Map(files.map((file) => [file.path, file]));
    for (const original of await this.mediaHealthRepository.getOriginalDigestsByPaths(byPath.keys().toArray())) {
      const file = byPath.get(original.originalPath);
      if (!file || known.get(file.path)) {
        continue;
      }
      // what a read of the file kept: both digests, and the size they are the digests of
      const stored =
        original.sha1 && original.sha256 && original.sizeInBytes !== null
          ? { sha1: original.sha1, sha256: original.sha256, sameSize: original.sizeInBytes === file.size }
          : undefined;
      if (original.checksumAlgorithm === ChecksumAlgorithm.sha1File) {
        const read = stored?.sha1.equals(original.checksum) ? stored : undefined;
        // the record is of a file of another size than this one is now: it says nothing about this one
        known.set(
          file.path,
          read && !read.sameSize ? null : { sha1: original.checksum, ...(read && { sha256: read.sha256 }) },
        );
      } else if (original.checksumAlgorithm === ChecksumAlgorithm.sha256File) {
        const read = stored?.sha256.equals(original.checksum) ? stored : undefined;
        known.set(
          file.path,
          read && !read.sameSize ? null : { sha256: original.checksum, ...(read && { sha1: read.sha1 }) },
        );
      } else if (stored?.sameSize) {
        // an external library's original records a checksum of its path; a scan kept what it read
        known.set(file.path, { sha1: stored.sha1, sha256: stored.sha256 });
      }
    }
    const unknown = files.filter(({ path }) => !known.has(path));
    for (const remembered of await this.foundFileRepository.getByPaths(unknown.map(({ path }) => path))) {
      const file = byPath.get(remembered.path);
      if (
        !file ||
        Number(remembered.sizeInBytes) !== file.size ||
        new Date(remembered.modifiedAt).getTime() !== file.mtime.getTime()
      ) {
        continue;
      }
      // A file a person took back from a photo, or chose to leave, is no candidate while it is the same file:
      // matched here, it could go back under that photo by itself and undo the person's Undo.
      known.set(
        file.path,
        (remembered.outcome !== 'left' || isLeftAsDeleted(remembered)) && remembered.sha1 && remembered.sha256
          ? { sha1: remembered.sha1, sha256: remembered.sha256 }
          : null,
      );
    }
    return known;
  }

  /** FL-1534: read a file's digests and remember them for the file it is, so it is not read again. */
  private async readOnce(file: FileOnDisk): Promise<KnownDigests | undefined> {
    let digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>;
    try {
      digests = await this.cryptoRepository.hashFileDigests(file.path);
    } catch (error) {
      this.logger.debug(`Could not hash missing media candidate ${file.path}: ${getErrorMessage(error)}`);
      return;
    }
    await this.rememberRead(file, digests);
    return digests;
  }

  /**
   * Keep what was read for the file that was read: only when it still has the size and modified time it
   * had before the read. Remembering is a saving, never a condition: a failure here changes nothing else.
   */
  private async rememberRead(
    file: FileOnDisk,
    digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>,
  ): Promise<void> {
    try {
      const after = await this.storageRepository.stat(file.path);
      if (
        after.size !== file.size ||
        digests.sizeInBytes !== file.size ||
        after.mtime.getTime() !== file.mtime.getTime()
      ) {
        return;
      }
    } catch {
      // gone since it was read: nothing to remember
      return;
    }
    await this.remember(file, digests);
  }

  /** Keep the digests of a file that is known to be the file that was read. */
  private async remember(
    file: FileOnDisk,
    digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>,
  ): Promise<void> {
    try {
      await this.foundFileRepository.remember({
        path: file.path,
        sizeInBytes: file.size,
        modifiedAt: file.mtime,
        sha1: digests.sha1,
        sha256: digests.sha256,
      });
    } catch (error) {
      this.logger.debug(`Could not remember what was read from ${file.path}: ${getErrorMessage(error)}`);
    }
  }

  /** The files among `paths` a search has to know the contents of: those there, of a size it looks for. */
  private async filesOfSize(paths: string[], wanted: (size: number) => boolean): Promise<FileOnDisk[]> {
    const files: FileOnDisk[] = [];
    for (const candidatePath of paths) {
      try {
        const stat = await this.storageRepository.stat(candidatePath);
        if (wanted(stat.size)) {
          files.push({ path: candidatePath, size: stat.size, mtime: stat.mtime });
        }
      } catch (error) {
        this.logger.debug(`Could not stat missing media candidate ${candidatePath}: ${getErrorMessage(error)}`);
      }
    }
    return files;
  }

  private async locateExternalCandidates(assets: MediaHealthAsset[]): Promise<Map<string, CandidateValidation[]>> {
    const result = new Map<string, CandidateValidation[]>();
    if (assets.length === 0) {
      return result;
    }

    const stored = await this.mediaHealthRepository.getAssetChecksums(assets.map(({ id }) => id));
    const storedByAsset = new Map(stored.map((checksum) => [checksum.assetId, checksum]));
    const targetByAsset = new Map<string, { asset: MediaHealthAsset; sha1: Buffer[]; sha256: Buffer[] }>();
    const sha1Targets = new Map<string, string[]>();
    const sha256Targets = new Map<string, string[]>();

    const addTarget = (index: Map<string, string[]>, digest: Buffer | undefined, assetId: string) => {
      if (!digest) {
        return;
      }
      const key = digest.toString('hex');
      index.set(key, [...(index.get(key) ?? []), assetId]);
    };

    for (const asset of assets) {
      if (!asset.libraryId) {
        continue;
      }
      const sidecar = storedByAsset.get(asset.id);
      const target = {
        asset,
        sha1: (asset.checksumAlgorithm === ChecksumAlgorithm.sha1File
          ? [asset.checksum]
          : asset.checksumAlgorithm === ChecksumAlgorithm.sha256File
            ? []
            : [sidecar?.sha1]
        ).filter((digest): digest is Buffer => !!digest),
        sha256: (asset.checksumAlgorithm === ChecksumAlgorithm.sha256File
          ? [asset.checksum]
          : asset.checksumAlgorithm === ChecksumAlgorithm.sha1File
            ? []
            : [sidecar?.sha256]
        ).filter((digest): digest is Buffer => !!digest),
      };
      targetByAsset.set(asset.id, target);
      for (const digest of target.sha1) {
        addTarget(sha1Targets, digest, asset.id);
      }
      for (const digest of target.sha256) {
        addTarget(sha256Targets, digest, asset.id);
      }
    }

    const targets: SearchTargets = { byAsset: targetByAsset, sha1: sha1Targets, sha256: sha256Targets };
    const assetsByLibrary = Map.groupBy(
      targetByAsset.values().map(({ asset }) => asset),
      ({ libraryId }) => libraryId!,
    );
    for (const [libraryId, libraryAssets] of assetsByLibrary) {
      const library = await this.libraryRepository.get(libraryId);
      if (!library) {
        continue;
      }
      const sizes = new Set(
        libraryAssets
          .map(({ id }) => storedByAsset.get(id)?.sizeInBytes)
          .filter((size): size is number => size !== undefined),
      );
      const hasUnknownSize = libraryAssets.some((asset) =>
        hasUnknownSizeTarget(targetByAsset.get(asset.id), storedByAsset.get(asset.id)),
      );
      const originalPaths = new Set(libraryAssets.map(({ originalPath }) => originalPath));
      for await (const batch of this.storageRepository.walk({
        pathsToCrawl: library.importPaths,
        exclusionPatterns: library.exclusionPatterns,
        includeHidden: false,
        take: 500,
      })) {
        // FL-1534: a file is read only when nothing on record says what it holds, and then once
        const files = await this.filesOfSize(
          batch.filter((candidatePath) => !originalPaths.has(candidatePath)),
          (size) => hasUnknownSize || sizes.has(size),
        );
        const known = await this.knownDigests(files);
        for (const file of files) {
          const candidatePath = file.path;
          const digests = known.has(candidatePath) ? known.get(candidatePath) : await this.readOnce(file);
          if (!digests) {
            continue;
          }
          for (const { assetId, algorithm } of matchTargets(targets, digests)) {
            if (targetByAsset.get(assetId)?.asset.libraryId !== libraryId) {
              continue;
            }
            const candidates = result.get(assetId) ?? [];
            const previous = candidates.find((candidate) => candidate.evidence.path === candidatePath);
            if (previous) {
              previous.evidence.algorithms = [
                ...new Set([...((previous.evidence.algorithms as string[] | undefined) ?? []), algorithm]),
              ];
              continue;
            }
            const existing = await this.assetRepository.getByLibraryIdAndOriginalPath(libraryId, candidatePath);
            const importedAssetId = existing && existing.id !== assetId ? existing.id : undefined;
            candidates.push({
              status: importedAssetId ? MediaHealthStatus.Candidate : MediaHealthStatus.Found,
              score: 1,
              evidence: {
                path: candidatePath,
                reason: importedAssetId ? 'candidate_already_imported' : 'checksum_match',
                algorithms: [algorithm],
                // The file's own digests, as measured or as recorded, for the review (FL-69).
                ...(digests.sha1 && { sha1: digests.sha1.toString('hex') }),
                ...(digests.sha256 && { sha256: digests.sha256.toString('hex') }),
                ...(importedAssetId && { assetId: importedAssetId }),
              },
              resolution: { autoRelinkable: !importedAssetId },
            });
            result.set(assetId, candidates);
          }
        }
      }
    }

    return result;
  }

  private async locateManagedCandidates(
    assets: MediaHealthAsset[],
    progress?: JobOf<JobName.MediaHealthLocateMissing>['managedSearch'],
    /** FL-69: where a new walk starts. Every account's library storage when not given. */
    startRoots?: string[],
  ) {
    const result = new Map<string, CandidateValidation[]>();
    if (assets.length === 0) {
      return { candidates: result, continuation: undefined };
    }

    const stored = await this.mediaHealthRepository.getAssetChecksums(assets.map(({ id }) => id));
    const storedByAsset = new Map(stored.map((checksum) => [checksum.assetId, checksum]));
    const knownSizes = new Set(stored.map(({ sizeInBytes }) => sizeInBytes));
    const targetByAsset = new Map<string, { asset: MediaHealthAsset; sha1: Buffer[]; sha256: Buffer[] }>();
    const sha1Targets = new Map<string, string[]>();
    const sha256Targets = new Map<string, string[]>();

    const addTarget = (index: Map<string, string[]>, digest: Buffer | undefined, assetId: string) => {
      if (!digest) {
        return;
      }
      const key = digest.toString('hex');
      const ids = index.get(key) ?? [];
      if (!ids.includes(assetId)) {
        index.set(key, [...ids, assetId]);
      }
    };

    for (const asset of assets) {
      const sidecar = storedByAsset.get(asset.id);
      const target = {
        asset,
        sha1: (asset.checksumAlgorithm === ChecksumAlgorithm.sha1File
          ? [asset.checksum]
          : asset.checksumAlgorithm === ChecksumAlgorithm.sha256File
            ? []
            : [sidecar?.sha1]
        ).filter((digest): digest is Buffer => !!digest),
        sha256: (asset.checksumAlgorithm === ChecksumAlgorithm.sha256File
          ? [asset.checksum]
          : asset.checksumAlgorithm === ChecksumAlgorithm.sha1File
            ? []
            : [sidecar?.sha256]
        ).filter((digest): digest is Buffer => !!digest),
      };
      targetByAsset.set(asset.id, target);
      for (const digest of target.sha1) {
        addTarget(sha1Targets, digest, asset.id);
      }
      for (const digest of target.sha256) {
        addTarget(sha256Targets, digest, asset.id);
      }
    }

    if (!progress) {
      const roots =
        startRoots ??
        (await this.userRepository.getList()).flatMap((user) => [
          StorageCore.getFolderLocation(StorageFolder.Upload, user.id),
          StorageCore.getLibraryFolder(user),
        ]);
      progress = { cursor: [...new Set(roots)].toReversed().map((path) => ({ path })), matches: {} };
    }
    const matches = new Map(
      Object.entries(progress.matches).map(([assetId, byPath]) => [
        assetId,
        new Map(Object.entries(byPath).map(([path, algorithms]) => [path, new Set(algorithms)])),
      ]),
    );
    const originalPaths = new Set(assets.map(({ originalPath }) => originalPath));
    const targets: SearchTargets = { byAsset: targetByAsset, sha1: sha1Targets, sha256: sha256Targets };
    const hasUnknownSize = assets.some((asset) =>
      hasUnknownSizeTarget(targetByAsset.get(asset.id), storedByAsset.get(asset.id)),
    );
    let hashedBytes = 0;
    // FL-1534: files an earlier step walked past with no reading budget left come first
    const waiting = [...(progress.pending ?? [])];
    const walk = this.storageRepository.walkWithCursor(progress.cursor, MANAGED_LOOKUP_MAX_ENTRIES);
    let walked = false;
    let spent = false;

    while (!spent) {
      const chunk = waiting.splice(0, LOOKUP_CHUNK);
      while (chunk.length < LOOKUP_CHUNK && !walked) {
        const next = await walk.next();
        if (next.done) {
          walked = true;
        } else {
          chunk.push(next.value);
        }
      }
      if (chunk.length === 0) {
        break;
      }
      // A photo with no recorded size is looked for among files of every size. With FL-1534 that reads
      // only files nothing is known about yet, once: never a photo's original, never a file read before.
      const files = await this.filesOfSize(
        chunk.filter((candidatePath) => !originalPaths.has(candidatePath)),
        (size) => hasUnknownSize || knownSizes.has(size),
      );
      const known = await this.knownDigests(files);
      for (const [index, file] of files.entries()) {
        let digests = known.get(file.path);
        if (digests === null) {
          continue;
        }
        if (!digests) {
          // Finish a single file even if it exceeds the byte target, so large videos cannot stall the cursor.
          if (hashedBytes >= MANAGED_LOOKUP_MAX_BYTES) {
            waiting.unshift(...files.slice(index).map(({ path }) => path));
            spent = true;
            break;
          }
          hashedBytes += file.size;
          digests = await this.readOnce(file);
          if (!digests) {
            continue;
          }
        }
        for (const { assetId, algorithm } of matchTargets(targets, digests)) {
          const byPath = matches.get(assetId) ?? new Map<string, Set<'sha1' | 'sha256'>>();
          const algorithms = byPath.get(file.path) ?? new Set<'sha1' | 'sha256'>();
          algorithms.add(algorithm);
          byPath.set(file.path, algorithms);
          matches.set(assetId, byPath);
        }
      }
    }
    await walk.return(undefined);

    const truncated = progress.cursor.length > 0 || waiting.length > 0;
    for (const [assetId, target] of targetByAsset) {
      const byPath = matches.get(assetId) ?? new Map<string, Set<'sha1' | 'sha256'>>();
      const sha1Paths = new Set([...byPath].filter(([, algorithms]) => algorithms.has('sha1')).map(([path]) => path));
      const sha256Paths = new Set(
        [...byPath].filter(([, algorithms]) => algorithms.has('sha256')).map(([path]) => path),
      );
      const conflict =
        target.sha1.length > 0 &&
        target.sha256.length > 0 &&
        sha1Paths.size > 0 &&
        sha256Paths.size > 0 &&
        [...sha1Paths].every((candidatePath) => !sha256Paths.has(candidatePath));

      result.set(
        assetId,
        [...byPath].map(([candidatePath, algorithms]) => ({
          status: conflict || truncated ? MediaHealthStatus.Candidate : MediaHealthStatus.Found,
          score: algorithms.size === 2 ? 1 : 0.99,
          evidence: {
            path: candidatePath,
            reason: conflict ? 'checksum_evidence_conflict' : 'checksum_match',
            algorithms: [...algorithms],
            searchTruncated: truncated,
            // A match is the recorded digest itself; kept for the review (FL-69).
            ...(algorithms.has('sha1') && target.sha1[0] && { sha1: target.sha1[0].toString('hex') }),
            ...(algorithms.has('sha256') && target.sha256[0] && { sha256: target.sha256[0].toString('hex') }),
          },
          resolution: { autoRelinkable: !conflict && !truncated },
        })),
      );
    }

    return {
      candidates: result,
      continuation: truncated
        ? {
            cursor: progress.cursor,
            ...(waiting.length > 0 && { pending: waiting }),
            matches: Object.fromEntries(
              [...matches].map(([assetId, byPath]) => [
                assetId,
                Object.fromEntries([...byPath].map(([path, algorithms]) => [path, [...algorithms]])),
              ]),
            ),
          }
        : undefined,
    };
  }

  private async validateManagedCandidate(asset: MediaHealthAsset, candidatePath: string, known?: FileDigests) {
    if (await isLockedPath(candidatePath)) {
      // FL-721: a sealed file holds ciphertext; it is never proven against a plaintext checksum
      return;
    }
    let digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>;
    try {
      digests = known ?? (await this.cryptoRepository.hashFileDigests(candidatePath));
    } catch (error) {
      this.logger.debug(`Could not revalidate missing media candidate ${candidatePath}: ${error}`);
      return;
    }
    const sidecars = await this.mediaHealthRepository.getAssetChecksums([asset.id]);
    const sidecar = sidecars[0];
    const matches =
      asset.checksumAlgorithm === ChecksumAlgorithm.sha1File
        ? digests.sha1.equals(asset.checksum)
        : asset.checksumAlgorithm === ChecksumAlgorithm.sha256File
          ? digests.sha256.equals(asset.checksum)
          : !!sidecar && digests.sha1.equals(sidecar.sha1) && digests.sha256.equals(sidecar.sha256);
    return matches ? digests : undefined;
  }

  /**
   * The photo's file changed (a repair, a put-back, a restore, a relink or an Undo): its details and previews are
   * read again from the file it uses now.
   * - Its details as work of the asking job's run, as before: the metadata read that follows keeps an import's rules
   *   for its own photos (no motion photos, no bursts, the imported capture time).
   * - FL-1985: its previews, and a video's encode, only after the storage template has moved the file. Thumbnails
   *   queued beside the details read queued the encode on the path the move was about to leave.
   *   - Outside a run, the details read leads there by itself: details, the move, previews, the encode.
   *   - In a run (an import, an administrator's Generate thumbnails), that chain can stop early: the run already
   *     holds this photo's finished details, move or thumbnail jobs, made from the old file, and drops a new request
   *     for one as done (Task 11b). So the move is queued outside the run too, and its previews and encode follow it.
   * - FL-845: first, what failed on the file it had, or was set aside after failing three times, is cleared. It says
   *   nothing about the file it uses now, and a set-aside step would leave the fixed photo without its details or
   *   previews for good.
   */
  private async queueRelinkJobs(assetId: string): Promise<void> {
    await this.mediaHealthRepository.clearProcessingFailures(assetId);
    await this.jobRepository.queueAll([{ name: JobName.SidecarCheck, data: { id: assetId, source: 'upload' } }]);
    if (queueExecution.getStore()?.claim.runId) {
      // With the template off, the move is skipped and still queues the previews (`JobService.onDone`)
      await this.jobRepository.queueOutsideRun([
        { name: JobName.StorageTemplateMigrationSingle, data: { id: assetId, source: 'upload' } },
      ]);
    }
  }

  private groupCandidates(candidates: MediaHealthCandidate[]): Map<string, MediaHealthCandidate[]> {
    const grouped = new Map<string, MediaHealthCandidate[]>();
    for (const candidate of candidates) {
      grouped.set(candidate.healthId, [...(grouped.get(candidate.healthId) ?? []), candidate]);
    }
    return grouped;
  }

  /**
   * A candidate as its reader may see it. The path is printed when it is inside the finding owner's
   * own storage or external library, or — for an administrator — a recovery location; anywhere else
   * (another account's folder, a recovery location seen by a non-administrator) it is described
   * instead and removed from the evidence too. Checksum, decode and root evidence are always given.
   */
  private mapCandidateForRoots(
    candidate: MediaHealthCandidate,
    ownerRoots: string[] | null,
    searchRoots: MediaHealthRoot[],
    chosen: boolean,
    auth: AuthDto,
  ): MediaHealthCandidateResponse {
    const evidence = (candidate.evidence ?? {}) as Record<string, unknown>;
    const root = rootForPath(searchRoots, candidate.candidatePath);
    const rootId = typeof evidence.rootId === 'string' ? evidence.rootId : (root?.id ?? null);
    const rootKind = rootId ? (rootKindOf(rootId) ?? null) : null;
    const isOwned =
      rootKind === 'recovery'
        ? auth.user.isAdmin
        : !ownerRoots || this.isPathWithinRoots(candidate.candidatePath, ownerRoots);
    const { path: _candidatePath, ...redactedEvidence } = evidence;
    const algorithms = Array.isArray(evidence.algorithms) ? evidence.algorithms : [];

    return {
      id: candidate.id,
      healthId: candidate.healthId,
      candidatePath: isOwned
        ? candidate.candidatePath
        : rootKind === 'recovery'
          ? 'Exact checksum match in a recovery location'
          : 'Exact checksum match in another user directory',
      status: candidate.status,
      visualMatchScore: candidate.visualMatchScore,
      evidence: isOwned ? evidence : redactedEvidence,
      resolution: candidate.resolution,
      checkedAt: asDateTimeString(candidate.checkedAt),
      rootId,
      rootKind,
      checksumMatch: algorithms.length > 0 && evidence.reason !== 'checksum_evidence_conflict',
      decodeValid: typeof evidence.decodeValid === 'boolean' ? evidence.decodeValid : null,
      chosen,
      checksums: (['sha1', 'sha256'] as const)
        .filter((algorithm) => typeof evidence[algorithm] === 'string')
        .map((algorithm) => ({ algorithm, value: evidence[algorithm] as string })),
    };
  }

  /**
   * Who relinked or recovered this original, from which location and when (FL-69), read from the
   * finding's evidence as its reader may see it: for anyone but an administrator the provenance was
   * already left out there, so this is null.
   */
  private provenanceFor(
    evidence: Record<string, unknown>,
    finding: MediaHealthFinding,
    searchRoots: MediaHealthRoot[],
  ): MediaHealthItemResponse['provenance'] {
    const source = evidence.provenance;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      return null;
    }
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
    const record = source as Record<string, unknown>;
    const recoveredBy = text(record.recoveredBy);
    const relinkedBy = text(record.relinkedBy);
    if (!recoveredBy && !relinkedBy) {
      return null;
    }
    const rootId = text(record.rootId);
    return {
      action: recoveredBy ? 'recovered' : 'relinked',
      userId: recoveredBy ?? relinkedBy,
      rootId,
      rootKind: rootId ? (rootKindOf(rootId) ?? null) : null,
      rootLabel: text(record.rootLabel) ?? searchRoots.find(({ id }) => id === rootId)?.label ?? null,
      at: text(record.recoveredAt) ?? (finding.resolvedAt ? asDateTimeString(finding.resolvedAt) : null),
      previousPath: text(evidence.previousPath),
      sourcePath: text(evidence.candidatePath),
    };
  }

  /**
   * A finding's evidence as its reader may see it (FL-69). An administrator sees all of it. Anyone
   * else sees paths only inside the finding owner's own storage (or external library): a copy taken
   * from a recovery location or another account's folder is described, and who recovered it from
   * which operator location is left out.
   */
  private findingEvidenceFor(evidence: unknown, ownerRoots: string[] | null, auth: AuthDto) {
    const source = { ...((evidence ?? {}) as Record<string, unknown>) };
    if (auth.user.isAdmin) {
      return source;
    }
    delete source.provenance;
    for (const key of ['candidatePath', 'previousPath', 'retainedPath']) {
      const value = source[key];
      if (typeof value === 'string' && ownerRoots && !this.isPathWithinRoots(value, ownerRoots)) {
        delete source[key];
      }
    }
    return source;
  }

  private isPathWithinRoots(candidatePath: string, roots: string[]) {
    return roots.some((root) => {
      const relative = path.relative(root, candidatePath);
      return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    });
  }
}
