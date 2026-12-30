import { type Repository, type Snapshot, dirStore } from '@frameleaf/backup-core';
import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CronTime } from 'cron';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  CloudBackupOwnerSetupResponseDto,
  OwnerBackupHistoryDto,
  OwnerBackupHistoryResponseDto,
  OwnerBackupPageDto,
  OwnerBackupsResponseDto,
} from 'src/dtos/cloud-backup-owner.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { OwnerRestoreDetailsContext } from 'src/services/cloud-backup-details.service.js';
import type {
  CloudBackupKeyMode,
  FrameleafCloudBackup,
  FrameleafCloudBackupManaged,
  FrameleafCloudBackupRestore,
  FrameleafCloudBackupRun,
} from 'src/types.js';
import type { SystemNotificationTemplate } from 'src/utils/notification-locale.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  CloudBackupCoverageResponseDto,
  CloudBackupExclusionsDto,
  CloudBackupExclusionsResponseDto,
  CloudBackupLicenceCoverageResponseDto,
  CloudBackupSelectionResponseDto,
  CloudBackupSelectionUpdateDto,
  OwnerBackupExclusionsDto,
  OwnerBackupExclusionsResponseDto,
} from 'src/dtos/cloud-backup-selection.dto.js';
import {
  CloudBackupBrowseDto,
  CloudBackupBrowseResponseDto,
  CloudBackupCheckDto,
  CloudBackupCheckResponseDto,
  CloudBackupDrillDto,
  CloudBackupEscrowDto,
  CloudBackupFileVersionsDto,
  CloudBackupFileVersionsResponseDto,
  CloudBackupGeneratedKeyDto,
  CloudBackupManifestAlbum,
  CloudBackupManifestAlbumsDto,
  CloudBackupManifestAlbumsResponseDto,
  CloudBackupManifestItem,
  CloudBackupManifestItemsDto,
  CloudBackupManifestItemsResponseDto,
  CloudBackupManifestsResponseDto,
  CloudBackupPruneDto,
  CloudBackupRecoveryHistoryDto,
  CloudBackupRecoveryHistoryRequestDto,
  CloudBackupRestoreDto,
  CloudBackupRunState,
  CloudBackupS3,
  CloudBackupSetupDto,
  CloudBackupStatusResponseDto,
  CloudBackupUnlockDto,
  CloudBackupVerifyDto,
} from 'src/dtos/cloud-backup.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import {
  AssetStatus,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  MlAdmissionRefusal,
  NotificationLevel,
  NotificationType,
  PushEventType,
  QueueName,
  StorageFolder,
  SystemMetadataKey,
} from 'src/enum.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import {
  type BackupRestoreReport,
  BackupRestoreReportRepository,
} from 'src/repositories/backup-restore-report.repository.js';
import { CloudBackupIndexRepository, CloudBackupLibraryAsset } from 'src/repositories/cloud-backup-index.repository.js';
import { CloudBackupKeyRepository } from 'src/repositories/cloud-backup-key.repository.js';
import { CloudBackupSelectionRepository } from 'src/repositories/cloud-backup-selection.repository.js';
import {
  CloudBackupClaimError,
  CloudBackupConnection,
  CloudBackupStoreError,
  CloudBackupStoreRepository,
} from 'src/repositories/cloud-backup-store.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import {
  FrameleafCloudBackupRepository,
  ManagedBackupApi,
} from 'src/repositories/frameleaf-cloud-backup.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { INSTANCE_KEY_FILE, InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MediaOperation,
  MediaOperationRepository,
  type MediaOperationWriteState,
} from 'src/repositories/media-operation.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { CloudBackupChoices } from 'src/services/cloud-backup-choices.js';
import { CloudBackupCoverage, type RunReportOutcome } from 'src/services/cloud-backup-coverage.js';
import { CloudBackupDetailsService } from 'src/services/cloud-backup-details.service.js';
import {
  DRILL_FAILED_BACKOFF_MS,
  DRILL_FAILURE_WORDS,
  DRILL_INTERVAL_DAYS,
  type DrillOutcome,
  type DrillStep,
  drillOutcomeOf,
  runRestoreDrill,
} from 'src/services/cloud-backup-drill.js';
import {
  type LostOriginalRestore,
  type LostOriginalTarget,
  backupLacksFile,
  bucketRefusal,
  holdsOwnBytes,
  isRestorableOriginal,
  lostOriginalCandidates,
  placeLostOriginal,
} from 'src/services/cloud-backup-lost-original.js';
import {
  CloudBackupBucket,
  CloudBackupMaintenance,
  CloudBackupVerifyResult,
  emptyPruneResult,
  emptyVerifyResult,
} from 'src/services/cloud-backup-maintenance.js';
import {
  BackupObjectReader,
  CloudBackupRestoreFile,
  CloudBackupRestoreResult,
  CloudBackupRestoreScope,
  CloudBackupRestoreSnapshot,
  CloudBackupRestorer,
  IN_PLACE_SCOPES,
  RESTORE_REPLACED_FOLDER,
  RestoreSpaceError,
  countEncryptedWithOlderKey,
  emptyRestoreResult,
  restorePlan,
} from 'src/services/cloud-backup-restore.js';
import { type CloudBackupRunSummary, CloudBackupRunner, summarizeCatalog } from 'src/services/cloud-backup-run.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { selectBackupLocation } from 'src/utils/backup-location-selection.js';
import { flushBuddyDirectory, writeBuddyFile } from 'src/utils/buddy-backup-vault.js';
import { browseBackup, fileVersions } from 'src/utils/cloud-backup-browse.js';
import { catalogFiles } from 'src/utils/cloud-backup-catalog.js';
import { type ClientBackupKeys, parseClientBackupKeys } from 'src/utils/cloud-backup-crypto.js';
import { escrowPassphraseProblem, unwrapBucketKey, wrapBucketKey } from 'src/utils/cloud-backup-escrow.js';
import { cloudBackupJxlEnabled } from 'src/utils/cloud-backup-jxl.js';
import { CloudBackupKeyChannel, loadBackupWorkerIdentity } from 'src/utils/cloud-backup-key-channel.js';
import {
  assertOwnerRestoreFile,
  assertOwnerRestorePath,
  captureOwnerRestoreFile,
} from 'src/utils/cloud-backup-owner-path.js';
import {
  checkOwnerRestoreItems,
  ownerRestoreHash,
  readBackupAssetRecord as readRecord,
} from 'src/utils/cloud-backup-owner-restore.js';
import { ownerBackupHistoryPage, ownerThumbnail } from 'src/utils/cloud-backup-owner.js';
import {
  type BackupRecoveryHistory,
  type BackupSnapshotRecord,
  appendBackupSnapshot,
  backupRecoveryHistorySchema,
  backupRecoveryPackageSchema,
  extendBackupHistory,
  mergeBackupHistory,
  readBackupHistory,
  selectBackupSnapshot,
  signBackupSnapshot,
  unwrapBackupRecoveryKit,
  wrapBackupRecoveryKit,
  writeBackupHistory,
} from 'src/utils/cloud-backup-recovery.js';
import { verificationDue } from 'src/utils/cloud-backup-retention.js';
import { type BackupLicenceScope, backupUserFingerprint, isLicenceEligible } from 'src/utils/cloud-backup-selection.js';
import { uploadWindow } from 'src/utils/cloud-backup-upload-hours.js';
import {
  VaultFileError,
  openVault,
  parseSnapshotObjectKey,
  readVaultCatalog,
  readVaultFile,
  readVaultSnapshot,
  restoreVaultFile,
  snapshotObjectKey,
  vaultKeyVersion,
} from 'src/utils/cloud-backup-vault.js';
import {
  CLOUD_BACKUP_KEY_FILE_FORMAT,
  CLOUD_BACKUP_OWN_MEMORY_ACKNOWLEDGEMENT,
  CloudBackupAssetDetails,
  CloudBackupManifest,
  CloudBackupManifestFile,
  CloudBackupRunResult,
  backupKeyFile,
  bucketRef,
  compactIso,
  emptyRunResult,
  keyFingerprint,
  manifestFileObjectKey,
  parseBackupKey,
  parseRunResult,
  recoveryCode,
  restoredChecksum,
  runProgress,
  s3SettingsProblem,
  signingRegion,
  withoutTrailingSlashes,
} from 'src/utils/cloud-backup.js';
import { compareCodeUnits } from 'src/utils/compare.js';
import { recordConfigHistory } from 'src/utils/config-history.js';
import { getConfig, readConfig, updateConfig, withEffectiveConfigWrite } from 'src/utils/config.js';
import { CLOUD_BACKUP_DUMP_PREFIX, isCloudBackupDumpName } from 'src/utils/database-backups.js';
import {
  advanceExecutionProgress,
  assertExecutionActive,
  executionSignal,
  reportExecutionProgress,
} from 'src/utils/execution-signal.js';
import { FIX_WAIT_MS } from 'src/utils/file-fix.js';
import { type BackupCoverageSnapshot } from 'src/utils/frameleaf-cloud-backup-coverage.js';
import {
  BACKUP_SNAPSHOT_KEY,
  BackupGrantResponse,
  BackupOperation,
  type BackupRunReport,
  MANAGED_ENTITLEMENT_MISSING_REFUSAL,
  backupGrantProblem,
  managedBackupRefusal,
  managedStorageRef,
} from 'src/utils/frameleaf-cloud-backup.js';
import {
  CLONE_SUSPECTED_NOTICE,
  identityDirectory,
  loadInstanceIdentity,
  readCloudLink,
} from 'src/utils/frameleaf-cloud-gateway.js';
import {
  FrameleafCloudError,
  cloudErrorCode,
  errorEnvelopeSchema,
  pausedException,
} from 'src/utils/frameleaf-cloud.js';
import {
  CloudBackupActivationProgress,
  type PushJobRef,
  activationLine,
  cloudBackupActivationProgress,
  pushJobData,
} from 'src/utils/frameleaf-push.js';
import {
  LOCKED_KEY_BACKUP_ROLE,
  lockedKeyFilePath,
  matchLockedEncryptionRow,
  readLockedKeyFile,
} from 'src/utils/locked-backup.js';
import { ManagedBackupAuthorizationError, managedBackupSession } from 'src/utils/managed-backup-session.js';
import { handlePromiseError } from 'src/utils/misc.js';
import {
  OperationClaimLostError,
  handBackOperation,
  settleOperationStop,
  withOperationExecution,
} from 'src/utils/operation-execution.js';
import {
  DRILL_REPORT_SIGNING_PREFIX,
  type SignedDrillReport,
  drillReportOf,
  signDrillReport,
} from 'src/utils/restore-drill-report.js';
import { ScheduleLock } from 'src/utils/schedule-lock.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';
import { isFileRootReachable } from 'src/utils/storage-reach.js';

/**
 * FL-2491: one key for each thing a restore brings back, and for whom, so that only the same restore working later takes
 * the notice of its failure away. All are as long, so none is the beginning of another.
 */
const restoreNoticeKey = ({ snapshot }: MediaOperation) => {
  const { owner, scope, assetIds, albumId, paths, folder } = snapshot as CloudBackupRestoreSnapshot;
  const what = [owner?.ownerId ?? null, scope, assetIds?.toSorted(), albumId, paths?.toSorted(), folder];
  return `cloud-backup:restore:${createHash('sha256').update(JSON.stringify(what)).digest('hex').slice(0, 32)}`;
};

const KIND = MediaOperationKind.CloudBackup;
/** FL-406: the notice template of each failed maintenance task, by its English name. */
const FAILED_TASK_TEMPLATE = {
  'Cloud backup check': 'cloud-backup-check-failed',
  'Cloud backup clean-up': 'cloud-backup-cleanup-failed',
  'Restore from cloud backup': 'cloud-restore-failed',
  // FL-1378: a drill whose report, even a failed unsigned one, could not be kept
  'Restore drill': 'restore-drill-not-recorded',
} as const;
/** FL-164: a restore uses the bucket too, so it never runs beside a backup operation, nor they beside it. */
const RESTORE_KIND = MediaOperationKind.CloudRestore;
const BUCKET_KINDS = [KIND, RESTORE_KIND];

/** How often the worker looks for a queued run. */
export const CLOUD_BACKUP_TICK_MS = 5000;
/** The claim lease, renewed on a timer while a file is in hand: a large video can take a while to upload. */
export const CLOUD_BACKUP_LEASE_MS = 10 * 60_000;
/** How long a run waits before it looks for an own-memory key again. */
export const CLOUD_BACKUP_KEY_WAIT_MS = 60_000;
/** How often a worker ends the manifests of runs that are over. */
const ABANDONED_SWEEP_INTERVAL_MS = 60_000;
/** A worker asks the others for an own-memory key at most this often. */
const KEY_ASK_INTERVAL_MS = 10_000;
/** FL-164: the cron job of the one server holding `DatabaseLock.FrameleafCloudBackupCheck`. */
export const CLOUD_BACKUP_VERIFY_CRON = 'cloudBackupVerify';
/** FL-164: whether a verification is due is looked at hourly; it runs when nothing else holds the bucket. */
const VERIFY_CHECK_EXPRESSION = '23 * * * *';
/** FL-164: a retryable refusal of managed storage waits this long when Frameleaf Cloud names no time. */
const MANAGED_RETRY_MS = 15 * 60_000;
/** FL-1769: a run report is tried this many times, waiting 5 s then 15 s (or Cloud's Retry-After, at most 30 s). */
const RUN_REPORT_ATTEMPTS = 3;
const RUN_REPORT_BACKOFF_MS = 5000;
const RUN_REPORT_MAX_WAIT_MS = 30_000;
/** FL-1769: at most this many unaccepted run reports are kept for the hourly check to send again. */
const MAX_UNREPORTED_RUNS = 20;
/** FL-164: while this server is not linked, a managed operation waits this long before it looks again. */
const MANAGED_UNLINKED_RETRY_MS = 60 * 60_000;
/** FL-164: the usage a status read shows is asked for again after this long. */
const MANAGED_USAGE_REFRESH_MS = 10 * 60_000;
/** FL-164: a check that failed is not tried again by the schedule for this long. */
const VERIFY_FAILED_BACKOFF_MS = 24 * 60 * 60_000;
/** FL-164: no check starts this close before the scheduled backup. */
const VERIFY_QUIET_MS = 60 * 60_000;
/** FL-164: a clean-up needs a dry run from the last day, with no backup since. */
const PRUNE_PREVIEW_VALID_MS = 24 * 60 * 60_000;
/** FL-164: items a restore list reads the library state of per query. */
const LIBRARY_STATE_BATCH = 5000;

/** FL-164: what `frameleaf-admin cloud-backup restore` restores from, and how much of it. */
export type CloudBackupBareMetalRestore = {
  /** The key file's content, the base64 key, or the recovery code. Never logged. */
  key: string;
  manifestKey?: string;
  scope: Extract<CloudBackupRestoreScope, 'files' | 'database' | 'library'>;
  restoreDatabase: boolean;
  offlineDirectory?: string;
} & ({ managed: true; s3?: never } | { managed?: false; s3: CloudBackupS3 });

/** FL-164: what a `cloud_backup` operation does; a row from before FL-164 has no task and is a backup run. */
type BackupTask = 'backup' | 'verify' | 'prune' | 'drill';

const taskOf = (operation: Pick<MediaOperation, 'snapshot'>): BackupTask => {
  const task = (operation.snapshot as { task?: unknown } | null)?.task;
  return (['verify', 'prune', 'drill'] as unknown[]).includes(task) ? (task as BackupTask) : 'backup';
};

const TASK_LABEL: Record<BackupTask, string> = {
  backup: 'Cloud backup',
  verify: 'Cloud backup check',
  prune: 'Cloud backup clean-up',
  drill: 'Restore drill',
};

/**
 * FL-164: a refusal of Frameleaf-managed storage that this server decides itself (not linked, a copy
 * suspected) rather than one Frameleaf Cloud answered.
 */
class ManagedStorageRefusal extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null,
    readonly cloneSuspected = false,
  ) {
    super(message);
    this.name = 'ManagedStorageRefusal';
  }
}

/** An unfinished run's state as the status card shows it. */
const runState = (status: MediaOperationStatus, pauseRequested: boolean): CloudBackupRunState => {
  switch (status) {
    case MediaOperationStatus.Queued: {
      return 'queued';
    }
    case MediaOperationStatus.Paused: {
      return 'paused';
    }
    case MediaOperationStatus.Cancelling:
    case MediaOperationStatus.Cancelled: {
      return 'cancelling';
    }
    case MediaOperationStatus.Preparing:
    case MediaOperationStatus.Rendering:
    case MediaOperationStatus.Validating:
    case MediaOperationStatus.Completed:
    case MediaOperationStatus.Failed: {
      return pauseRequested ? 'pausing' : 'running';
    }
  }
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const asIso = (value: Date | string | null | undefined): string | null =>
  value ? (value instanceof Date ? value : new Date(value)).toISOString() : null;

/**
 * Cloud backup (FL-160, CLD-301; FL-1676): claim one bucket per server, keep its recovery key file in one of
 * three key modes, and back up runs as durable jobs into a repository of the backup engine
 * (`packages/backup-core`, `frameleaf-repository` v1), encrypted on this server: storage sees no name, no
 * folder shape and no file sizes, only how many objects there are, how big and when written.
 *
 * - **One bucket per server.** Setup claims an empty bucket by writing `frameleaf-backup.json` with this
 *   server's instance id; a bucket claimed by another server, claimed with another key, or holding
 *   other files is refused. The claim is recorded in `SystemMetadataKey.FrameleafCloudBackup`.
 * - **Key modes.** `server`: this server generates the key and keeps it in a 0600 file under the
 *   identity directory, and the recovery kit is shown once. `own-stored`: a key made in the browser,
 *   with a copy in that file. `own-memory`: never saved; `POST admin/cloud/backup/key/unlock` loads it
 *   after each restart, handed to the other workers in memory, and runs wait until it is loaded. The
 *   key never goes into the configuration, a database dump, a log or a response.
 * - **Runs.** A run is a `media_operation` of kind `cloud_backup`: the database dump first (`db/v1/`), then
 *   every original, sidecar and profile image under a keyed name (`o/v1/…`, uploaded once, never twice),
 *   then the manifest (`m/v1/…json.gz`). The cursor is written every 25 assets, a pause or cancel is
 *   honoured there, and a claim after a restart finishes the same manifest. Nothing on this server is
 *   ever deleted or changed by a run except its own temporary database dump; Locked media is backed up
 *   like any other (backend work reaches it), and nothing a run reads is shown to anybody.
 *
 * FL-164 (CLD-302) completes it:
 *
 * - **Schedule.** The one server holding `DatabaseLock.FrameleafCloudBackupCheck` runs the schedule's cron
 *   (`frameleafCloud.cloudBackup.schedule.cronExpression`) and the hourly verification check. Every
 *   operation on the bucket is created under `DatabaseLock.FrameleafCloudBackup` and refused while another
 *   `cloud_backup` or `cloud_restore` operation is unfinished, so a scheduled run never duplicates one in
 *   progress and nothing ever uses the bucket beside anything else.
 * - **Retention** (`prune`) after every scheduled run, or by hand after a dry run: see
 *   `CloudBackupMaintenance`. **Verification** (`verify`): a weekly sample and a monthly full pass.
 * - **Frameleaf-managed storage.** Setup asks Frameleaf Cloud for this server's bucket
 *   (`POST /v1/backup/grant`); every operation rotates the bucket-scoped key first
 *   (`POST /v1/backup/grant/rotate`) and holds it in memory for that operation only, never persisted. A
 *   read-only grant stops uploads and clean-ups without touching this server's files; restores and
 *   verifications keep working. A suspected copy of this server, a withdrawn grant or a missing plan stops
 *   with its reason; a rate limit or an unreachable cloud waits and tries again.
 * - **Escrow** (server key mode only): the key wrapped under a passphrase with scrypt and stored with
 *   Frameleaf Cloud, which cannot unwrap it.
 * - **Restore** by manifest as a `cloud_restore` operation: see `CloudBackupRestorer`.
 */
@Injectable()
export class CloudBackupService {
  private readonly keyChannel: CloudBackupKeyChannel;
  /** Copies held by the one active bucket operation, independent of a subsequent memory lock. */
  private readonly operationKeys = new Set<Buffer>();
  private clientKeys = new Map<string, ClientBackupKeys>();
  private importedHistory = new Map<string, BackupRecoveryHistory>();
  /** Callers waiting for another worker to share the own-memory key. */
  private keyWaiters = new Set<() => void>();
  private readonly keyDiscovery = new Map<
    string,
    { requiredVersion: number; lastAskAt: number; lastAskVersion: number }
  >();
  private lastAbandonedSweepAt = 0;
  /** How long a status read or "Back up now" waits for another worker to share an own-memory key. */
  keyAskMs = 1000;
  private tickHandle?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private stopping = false;
  private readonly workerId = `cloud-backup-${randomUUID()}`;
  /** FL-164: this process holds the schedule (`DatabaseLock.FrameleafCloudBackupCheck`). */
  private schedule?: ScheduleLock<SystemConfig>;
  /** FL-1337: the managed lost-original reads of this process, one after another (each rotates the key). */
  private managedLostOriginalReads: Promise<unknown> = Promise.resolve();
  private managedUsageRefresh: Promise<FrameleafCloudBackup> | null = null;
  /** FL-164: the last manifest a restore list read, so paging through it reads the bucket once. */
  private manifestCache?: { bucketRef: string; key: string; binding: string; manifest: CloudBackupManifest };
  private readonly maintenance: CloudBackupMaintenance;
  private readonly restorer: CloudBackupRestorer;
  private readonly runner: CloudBackupRunner;
  /**
   * FL-1676: the run lease the one active bucket operation holds in Frameleaf Cloud (FC-284), renewed while
   * it runs and given back when it ends. `lost` aborts the operation: it must stop writing at once.
   */
  private lease?: { leaseId: string; timer: ReturnType<typeof setInterval>; lost: AbortController };
  /** FL-362: each run's numeric coverage, published to Frameleaf Cloud. */
  private readonly coverage: CloudBackupCoverage;
  /** FL-362: each account's choice, and why a backup holds no original of an item. */
  private readonly choices: CloudBackupChoices;

  constructor(
    private logger: LoggingRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private forkSchemaRepository: AssetChecksumRepository,
    private databaseRepository: DatabaseRepository,
    private instanceIdentityRepository: InstanceIdentityRepository,
    private frameleafCloudRepository: FrameleafCloudRepository,
    private eventRepository: EventRepository,
    private websocketRepository: WebsocketRepository,
    private operations: MediaOperationRepository,
    private storageRepository: StorageRepository,
    private cryptoRepository: CryptoRepository,
    private store: CloudBackupStoreRepository,
    private index: CloudBackupIndexRepository,
    private keys: CloudBackupKeyRepository,
    private databaseBackup: DatabaseBackupService,
    private cloudBackup: FrameleafCloudBackupRepository,
    private userRepository: UserRepository,
    private cronRepository: CronRepository,
    private jobRepository: JobRepository,
    private details: CloudBackupDetailsService,
    private selection: CloudBackupSelectionRepository,
    private lockedEncryptionRepository: LockedEncryptionRepository,
    private drills: BackupRestoreReportRepository,
  ) {
    this.logger.setContext(CloudBackupService.name);
    this.keyChannel = new CloudBackupKeyChannel(this.workerId, () =>
      loadBackupWorkerIdentity(join(identityDirectory(this.configRepository), INSTANCE_KEY_FILE)),
    );
    this.maintenance = new CloudBackupMaintenance(index, logger);
    this.restorer = new CloudBackupRestorer(storageRepository, cryptoRepository, logger);
    this.runner = new CloudBackupRunner(index, logger, async (path) =>
      (await cryptoRepository.hashFile(path, 'sha256')).toString('hex'),
    );
    this.coverage = new CloudBackupCoverage(
      selection,
      cloudBackup,
      logger,
      () => this.managedApi(),
      () => this.linkedInstanceId(),
    );
    this.choices = new CloudBackupChoices(selection);
  }

  /* ------------------------------------------------------------------ */
  /* Status and setup                                                    */
  /* ------------------------------------------------------------------ */

  async getStatus(): Promise<CloudBackupStatusResponseDto> {
    const [config, stored, active, activeRestore, link] = await Promise.all([
      this.readSettings(),
      this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup),
      this.operations.getActiveOfKind(KIND),
      this.operations.getActiveOfKind(RESTORE_KIND),
      readCloudLink(this.gatewayDeps()),
    ]);
    const settings = config.frameleafCloud.cloudBackup;
    let metadata = stored;
    if (stored?.target === 'managed') {
      if (stored.managed?.usage) {
        // Stale-while-revalidate: serve the cached managed usage right away and refresh from Frameleaf Cloud
        // in the background so Overview and Backup status never block on external network latency.
        if (link.linked && Date.now() - Date.parse(stored.managed.checkedAt) >= MANAGED_USAGE_REFRESH_MS) {
          void this.refreshManagedUsageCoalesced(stored, link.linked);
        }
      } else {
        metadata = await this.refreshManagedUsageCoalesced(stored, link.linked);
      }
    }
    const configured = !!metadata && settings.enabled && settings.target !== 'off';
    const usage = metadata?.managed?.usage;
    const [activeRow, restoreRow, keyLoaded, coverage, bucketUsage, drill] = await Promise.all([
      active ? this.operations.getOfKind(active.id, KIND) : Promise.resolve(undefined),
      activeRestore ? this.operations.getOfKind(activeRestore.id, RESTORE_KIND) : Promise.resolve(undefined),
      metadata
        ? this.loadKeyOrAsk(metadata)
            .then(Boolean)
            .catch(() => false)
        : Promise.resolve(false),
      metadata ? this.coverage.state().catch(() => null) : Promise.resolve(null),
      usage
        ? Promise.resolve({ objects: usage.objects, bytes: usage.bytesCurrent })
        : metadata
          ? this.ownBucketUsage(metadata.bucketRef)
          : Promise.resolve(null),
      this.drillStatus(configured),
    ]);

    return {
      configured,
      target: settings.enabled ? settings.target : 'off',
      managedAvailable: link.linked,
      endpoint: metadata?.endpoint ?? null,
      region: metadata?.region ?? null,
      bucket: metadata?.bucket ?? null,
      instanceId: metadata?.instanceId ?? null,
      claimedAt: metadata?.claimedAt ?? null,
      keyMode: metadata?.keyMode ?? null,
      keyFingerprint: metadata?.keyFingerprint ?? null,
      keyLoaded,
      lastRun: metadata?.lastRun ? this.mapLastRun(metadata.lastRun) : null,
      coverage,
      lastSuccessAt: metadata?.lastSuccessAt ?? null,
      lastManifestKey: metadata?.lastManifestKey ?? null,
      usage: bucketUsage,
      ...(metadata?.bytesSaved !== undefined && { bytesSaved: metadata.bytesSaved }),
      activeRun: activeRow ? this.mapActiveRun(activeRow) : null,
      activeRestore: restoreRow ? this.mapActiveRestore(restoreRow) : null,
      lastRestore: metadata?.lastRestore ? this.mapLastRestore(metadata.lastRestore) : null,
      lastVerify: metadata?.lastVerify ? { ...metadata.lastVerify, error: metadata.lastVerify.error ?? null } : null,
      lastPrune: metadata?.lastPrune ?? null,
      ...drill,
      managed: metadata?.managed
        ? {
            storageId: metadata.managed.storageId ?? null,
            location: metadata.managed.location ?? null,
            readOnly: metadata.managed.readOnly,
            readOnlyReason: metadata.managed.readOnlyReason,
            quotaBytes: metadata.managed.quotaBytes,
            usedBytes: usage?.bytesCurrent ?? null,
            objects: usage?.objects ?? null,
            allowanceBytes: usage?.allowanceBytes ?? null,
            extraBlocks: usage?.extraBlocks ?? null,
            measuredAt: usage?.measuredAt ?? null,
            refusal: metadata.managed.refusal ?? null,
          }
        : null,
      escrow: {
        available: metadata?.keyMode === 'server' && link.linked,
        stored: !!metadata?.escrow,
        storedAt: metadata?.escrow?.storedAt ?? null,
        outdated:
          !!metadata?.escrow &&
          (metadata.escrow.keyVersion ?? 1) < (this.clientKeys.get(metadata.keyFingerprint)?.current ?? 1),
      },
    };
  }

  /**
   * FL-1676: your own bucket's size as this server last saw it: the files and bytes the newest kept backup
   * holds. Stored data is shared between backups, so this is what one restore brings back, not what is billed.
   */
  private async ownBucketUsage(bucket: string) {
    const [newest] = await this.index.listKeptManifests(bucket);
    return { objects: newest?.fileCount ?? 0, bytes: newest?.bytes ?? 0 };
  }

  /**
   * FL-234: the activation chain for the server's owner (an administrator) to poll. Stored metadata and
   * the active operation only: no Frameleaf Cloud call, and nothing about the bucket, key, usage or files.
   */
  async getOwnerSetup(auth: AuthDto): Promise<CloudBackupOwnerSetupResponseDto> {
    if (auth.sharedLink || !auth.user.isAdmin) {
      throw new ForbiddenException('Only the server owner can read the cloud backup setup');
    }
    return this.ownerSetupState();
  }

  /** The owner setup state behind `getOwnerSetup`, for the server's own use (FL-228 activation pushes). */
  private async ownerSetupState(): Promise<CloudBackupOwnerSetupResponseDto> {
    const [config, metadata, active, link] = await Promise.all([
      this.readSettings(),
      this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup),
      this.operations.getActiveOfKind(KIND),
      readCloudLink(this.gatewayDeps()),
    ]);
    const settings = config.frameleafCloud.cloudBackup;
    const target = settings.enabled ? settings.target : 'off';
    const activeRow = active ? await this.operations.getOfKind(active.id, KIND) : undefined;
    const activeBackup = activeRow && taskOf(activeRow) === 'backup' ? activeRow : undefined;

    let entitlement: CloudBackupOwnerSetupResponseDto['entitlement'] = 'not-applicable';
    if (target === 'managed') {
      const refused = metadata?.managed?.refusal === MANAGED_ENTITLEMENT_MISSING_REFUSAL;
      entitlement = link.linked && !refused ? 'seen' : 'pending';
    }

    let firstRun: CloudBackupOwnerSetupResponseDto['firstRun'] = 'not-started';
    if (metadata?.lastSuccessAt) {
      firstRun = 'done';
    } else if (activeBackup) {
      const state = runState(activeBackup.status as MediaOperationStatus, !!activeBackup.pauseRequestedAt);
      firstRun = state === 'queued' ? 'queued' : 'running';
    } else if (metadata?.lastRun?.status === 'failed') {
      firstRun = 'failed';
    }

    return {
      target,
      entitlement,
      bucketClaimed: !!metadata,
      claimedAt: metadata?.claimedAt ?? null,
      keyLoaded: metadata ? !!(await this.loadKeyOrAsk(metadata).catch(() => null)) : false,
      firstRun,
      nextRunAt:
        metadata && target !== 'off'
          ? this.nextScheduledRun(settings.schedule.cronExpression, serverTimeZone(config.server))
          : null,
    };
  }

  /**
   * FL-234: when the configured schedule next starts a backup, or null for an expression that never
   * does. FL-426: on the server's clock, in the time zone chosen for it.
   */
  private nextScheduledRun(cronExpression: string, timeZone: string): string | null {
    try {
      return new CronTime(cronExpression, timeZone).sendAt().toUTC().toISO();
    } catch {
      return null;
    }
  }

  /** Internal availability only: no grants, remote usage calls or admin settings in the public DTO. */
  async getSafetyAvailability(): Promise<{
    state: 'off' | 'not-linked' | 'not-configured' | 'paused-key-unloaded' | 'ready';
    bucket: string | null;
    /** FL-301: Frameleaf-managed storage is read-only, so new items wait; restores keep working. */
    readOnly: boolean;
    /** Why, as Frameleaf Cloud last said (`plan_full`, …); open-ended, null when it did not say. */
    readOnlyReason: string | null;
  }> {
    const unavailable = { bucket: null, readOnly: false, readOnlyReason: null };
    const settings = (await this.readSettings()).frameleafCloud.cloudBackup;
    if (!settings.enabled || settings.target === 'off') return { state: 'off', ...unavailable };
    if (settings.target === 'managed' && !(await readCloudLink(this.gatewayDeps())).linked)
      return { state: 'not-linked', ...unavailable };
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata || metadata.target !== settings.target) return { state: 'not-configured', ...unavailable };
    if (settings.target === 'byo-s3' && bucketRef(settings.s3.endpoint, settings.s3.bucket) !== metadata.bucketRef)
      return { state: 'not-configured', ...unavailable };
    const key = await this.loadKeyOrAsk(metadata).catch(() => null);
    const readOnly = settings.target === 'managed' && !!metadata.managed?.readOnly;
    return {
      state: key ? 'ready' : 'paused-key-unloaded',
      bucket: metadata.bucketRef,
      readOnly,
      readOnlyReason: readOnly ? (metadata.managed?.readOnlyReason ?? null) : null,
    };
  }

  private refreshManagedUsageCoalesced(metadata: FrameleafCloudBackup, linked: boolean): Promise<FrameleafCloudBackup> {
    if (this.managedUsageRefresh) {
      return this.managedUsageRefresh;
    }
    const pending = this.refreshManagedUsage(metadata, linked).finally(() => {
      if (this.managedUsageRefresh === pending) {
        this.managedUsageRefresh = null;
      }
    });
    this.managedUsageRefresh = pending;
    return pending;
  }

  /**
   * FL-164: Frameleaf-managed storage's usage and read-only state, asked for again when the last answer is
   * older than ten minutes. `GET /v1/backup/usage` issues no key, so it never disturbs a running
   * operation. A failure keeps what was last known.
   */
  private async refreshManagedUsage(metadata: FrameleafCloudBackup, linked: boolean): Promise<FrameleafCloudBackup> {
    const measured = metadata.managed?.usage ? Date.parse(metadata.managed.checkedAt) : NaN;
    if (!linked || Date.now() - measured < MANAGED_USAGE_REFRESH_MS) {
      return metadata;
    }
    try {
      const usage = await this.cloudBackup.usage(await this.managedApi());
      let refreshed = metadata;
      await this.updateMetadata((current) => {
        if (
          current.target !== metadata.target ||
          current.bucketRef !== metadata.bucketRef ||
          current.keyFingerprint !== metadata.keyFingerprint ||
          current.instanceId !== metadata.instanceId ||
          current.bucket !== metadata.bucket ||
          current.region !== metadata.region ||
          current.managed?.storageId !== metadata.managed?.storageId ||
          current.managed?.location?.locationId !== metadata.managed?.location?.locationId
        )
          return current;
        const managed = {
          ...current.managed,
          quotaBytes: usage.includedBytes,
          readOnly: usage.readOnly,
          readOnlyReason: usage.readOnlyReason,
          usage: {
            measuredAt: usage.measuredAt,
            bytesCurrent: usage.bytesCurrent,
            objects: usage.objects,
            allowanceBytes: usage.allowanceBytes,
            extraBlocks: usage.extraBlocks,
          },
          checkedAt: new Date().toISOString(),
        };
        refreshed = { ...current, managed };
        return refreshed;
      });
      return refreshed;
    } catch (error) {
      this.logger.warn(`Could not read the managed backup usage: ${errorMessage(error)}`);
      return metadata;
    }
  }

  /**
   * "Check bucket": the credentials can list and write the bucket and it keeps versions. A throwaway test file
   * is written and deleted; nothing is claimed and nothing is saved.
   */
  async check(dto: CloudBackupCheckDto): Promise<CloudBackupCheckResponseDto> {
    const connection = await this.connectionFor(dto.s3);
    let state: 'empty' | 'claimed' | 'not-empty';
    try {
      ({ state } = await this.store.probe(connection));
    } catch (error) {
      throw this.asRequestError(error);
    }
    switch (state) {
      case 'empty': {
        return {
          ok: true,
          state,
          message: 'Connected. The provider accepted and returned a test file, and keeps versions.',
        };
      }
      case 'claimed': {
        return {
          ok: true,
          state,
          message:
            'Connected. This bucket already holds a Frameleaf claim: only the server that claimed it, with its key, can use it.',
        };
      }
      case 'not-empty': {
        return {
          ok: false,
          state,
          message:
            'Connected, but this bucket already contains other files. Use an empty bucket dedicated to this server.',
        };
      }
    }
  }

  /**
   * "Generate a key for me": a new 256-bit key made by this server, returned this once so the recovery kit
   * can show it. Nothing is stored until setup claims the bucket with it.
   */
  generateKey(): CloudBackupGeneratedKeyDto {
    const key = this.cryptoRepository.randomBytes(32);
    return {
      key: key.toString('base64'),
      fingerprint: keyFingerprint(key),
      recoveryCode: recoveryCode(key),
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Claim the bucket with the chosen key and turn cloud backup on. Refused while an operation is active,
   * without the typed acknowledgement in own-memory mode, and for any bucket the claim refuses. The key is
   * stored only in the stored key modes, in its 0600 file; your own bucket's secret access key goes into
   * the configuration as a write-only credential. FL-164: Frameleaf-managed storage asks Frameleaf Cloud for
   * this server's bucket and a key for it, used for the claim and then forgotten.
   */
  async setup(auth: AuthDto, dto: CloudBackupSetupDto): Promise<CloudBackupStatusResponseDto> {
    this.requireEditableConfig();
    // the check that nothing holds the bucket, the managed key and the claim happen under the bucket lock,
    // so no operation starts (or rotates the key) in between
    await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudBackup, () => this.setupLocked(auth, dto));
    return this.getStatus();
  }

  private async setupLocked(auth: AuthDto, dto: CloudBackupSetupDto): Promise<void> {
    const keyRevision = this.keyChannel.revision;
    if (await this.activeBucketOperation()) {
      throw new ConflictException('Wait for the running backup to finish, or cancel it, before changing the setup.');
    }
    if (dto.target === 'byo-s3' && !dto.s3) {
      throw new BadRequestException('Enter your bucket’s storage address, name and access key.');
    }
    if (
      dto.keyMode === 'own-memory' &&
      dto.acknowledgement?.trim().toLowerCase() !== CLOUD_BACKUP_OWN_MEMORY_ACKNOWLEDGEMENT
    ) {
      throw new BadRequestException(
        'Type “I understand” to confirm that a lost key means every backup in this bucket is permanently unreadable.',
      );
    }

    const key = this.parseKey(dto.key);
    let recovery: Buffer | null = null;
    let managed: Awaited<ReturnType<CloudBackupService['managedGrantForSetup']>> | null = null;
    try {
      const fingerprint = keyFingerprint(key);
      const identity = await loadInstanceIdentity(this.gatewayDeps());
      // Every backup is encrypted on this server, so setup needs the recovery key file's client roots.
      if (!this.readClientKeys(dto.key, key, identity.instanceId, false))
        throw new BadRequestException('Use a complete backup recovery key file.');
      if (dto.target === 'managed') {
        // FL-228: the plan is active and the server has it; storage is being prepared (step 3 of 4)
        await this.announceActivation({ preparing: true });
      }
      managed = dto.target === 'managed' ? await this.managedGrantForSetup() : null;
      const connection = managed ? managed.connection : await this.connectionFor(dto.s3!);
      recovery = dto.keyMode === 'own-memory' ? this.memoryRecovery(dto.key, key, identity.instanceId) : null;

      // Keep the stored key even on claim failure: the provider may commit before its response is lost.
      if (dto.keyMode !== 'own-memory') {
        await this.storeKey(dto.keyMode, key, {
          instanceId: identity.instanceId,
          bucket: connection.bucket,
          keyFile: dto.key,
        });
      }

      let claim: { existing: boolean; claimedAt: string };
      try {
        claim = await this.store.claim(connection, {
          instanceId: identity.instanceId,
          keyFingerprint: fingerprint,
          now: new Date(),
        });
      } catch (error) {
        throw this.asRequestError(error);
      }

      const { oldConfig, newConfig } = await this.databaseRepository.withLock(
        DatabaseLock.SystemConfigUpdate,
        async () => {
          const result = await withEffectiveConfigWrite(this.configRepos(), async (repos) => {
            const current = await readConfig(repos);
            const next = structuredClone(current);
            next.frameleafCloud.cloudBackup = {
              ...current.frameleafCloud.cloudBackup,
              enabled: true,
              target: dto.target,
              // managed storage's key is issued per operation and never kept; your own bucket's is
              s3: managed
                ? current.frameleafCloud.cloudBackup.s3
                : {
                    endpoint: connection.endpoint,
                    region: dto.s3?.region?.trim() ?? '',
                    bucket: connection.bucket,
                    accessKeyId: connection.accessKeyId,
                    secretAccessKey: connection.secretAccessKey,
                  },
              keyMode: dto.keyMode,
              // FL-2020: on by default for a new Cloud Backup; preserved (off by default) when reclaiming an existing one
              compactPhotos: claim.existing ? current.frameleafCloud.cloudBackup.compactPhotos : true,
              // escrow belongs to one server-generated key; a new setup starts without it
              escrow: false,
            };
            const saved = await updateConfig(repos, next);
            return { oldConfig: current, newConfig: saved };
          });
          // FL-146 (FL-66): listed in the settings history as a Frameleaf Cloud change, under the same lock
          await recordConfigHistory(this.historyRecorder(), result.oldConfig, result.newConfig, auth.user, {
            kind: 'settings',
            source: 'frameleaf-cloud',
          });
          return result;
        },
      );
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });

      const previous = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
      const legacyClaim =
        managed &&
        claim.existing &&
        previous?.target === 'managed' &&
        !previous.managed?.storageId &&
        previous.bucketRef.startsWith('https://') &&
        previous.bucketRef.endsWith(`/${previous.bucket}`) &&
        previous.bucket === connection.bucket &&
        previous.region === connection.region &&
        previous.instanceId === identity.instanceId &&
        previous.keyFingerprint === fingerprint;
      const ref = legacyClaim
        ? previous.bucketRef
        : managed
          ? managedStorageRef(managed.state.storageId)
          : bucketRef(connection.endpoint, connection.bucket);
      const managedState = managed && { ...managed.state, ...(legacyClaim && { storageId: undefined }) };
      // A new claim means the bucket was empty: whatever the index remembers of it (an emptied or recreated
      // bucket) is gone, and the first run reads the bucket's listing again.
      if (!claim.existing) {
        await this.index.deleteBucket(ref);
      }
      const sameBucket = claim.existing && previous?.bucketRef === ref && previous.keyFingerprint === fingerprint;
      await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudBackup, {
        target: dto.target,
        bucketRef: ref,
        endpoint: connection.endpoint,
        region: connection.region,
        bucket: connection.bucket,
        instanceId: identity.instanceId,
        claimedAt: claim.claimedAt,
        keyMode: dto.keyMode,
        keyFingerprint: fingerprint,
        lastCheckAt: new Date().toISOString(),
        ...(managedState && { managed: managedState }),
        ...(sameBucket && {
          reconciledAt: previous.reconciledAt,
          lastRun: previous.lastRun,
          lastSuccessAt: previous.lastSuccessAt,
          lastManifestKey: previous.lastManifestKey,
          ...(previous.bytesSaved !== undefined && { bytesSaved: previous.bytesSaved }),
          lastVerify: previous.lastVerify,
          lastFullVerifyAt: previous.lastFullVerifyAt,
          lastPrune: previous.lastPrune,
          lastRestore: previous.lastRestore,
        }),
      });

      // Own-memory: held here. Only authenticated workers receive recipient-encrypted replies.
      if (dto.keyMode === 'own-memory') {
        if (
          !this.keyChannel.setKey(
            { instanceId: identity.instanceId, bucketRef: ref, keyFingerprint: fingerprint },
            key,
            keyRevision,
            recovery,
          )
        ) {
          throw new ConflictException(
            'The backup key was changed or locked during setup. Load the key again if needed.',
          );
        }
        this.readClientKeys(recovery?.toString() ?? '', key, identity.instanceId);
        await this.announceKeyVersion({ instanceId: identity.instanceId, bucketRef: ref, keyFingerprint: fingerprint });
      } else {
        this.clearMemoryKey();
      }
      // Frameleaf Cloud keeps escrow for the server key mode only, and warns when a schedule stops running
      await this.reportAgentSettings(dto.keyMode, true);
      // a copy of another key would only mislead a recovery: it goes when the key changes
      if (previous?.keyFingerprint !== fingerprint) {
        await this.deleteStaleEscrow();
      }

      this.logger.log(
        `Cloud backup set up by ${auth.user.id}: ${dto.target === 'managed' ? 'Frameleaf-managed' : 'own'} bucket ${connection.bucket} ${claim.existing ? 'reclaimed' : 'claimed'}, key ${fingerprint} (${dto.keyMode})`,
      );
      // FL-228: storage is ready; the activation chain moves on to the first backup
      if (!sameBucket || !previous?.lastSuccessAt) {
        await this.announceActivation();
      }
    } finally {
      recovery?.fill(0);
      if (dto.keyMode === 'own-memory') key.fill(0);
      // FL-1676: the claim is written under a run lease of its own; given back at once
      if (managed) {
        await this.cloudBackup
          .releaseLease(await this.managedApi(), managed.leaseId)
          .catch((error: unknown) => this.logger.warn(`Could not give the setup lease back: ${errorMessage(error)}`));
      }
    }
  }

  /**
   * FL-228: the Cloud Backup activation chain for the owner's devices (the Live Activity on iOS, a
   * progress notification on Android). Only Frameleaf-managed storage has the chain, and once the first
   * backup is done it is over: `completed` says that this call reports that very backup. Never fails the
   * caller.
   */
  private async announceActivation({ completed = false, preparing = false } = {}) {
    try {
      const progress: CloudBackupActivationProgress | null = preparing
        ? {
            step: 3,
            total: 4,
            stage: 'preparing-storage',
            state: 'active',
            firstRun: 'not-started',
            nextRunAt: null,
          }
        : cloudBackupActivationProgress(await this.ownerSetupState());
      if (!progress || (progress.state === 'complete' && !completed)) {
        return;
      }
      await this.eventRepository.emit('PushNotify', {
        type: PushEventType.CloudBackupActivation,
        admins: true,
        title: 'Cloud Backup setup',
        body: activationLine(progress),
        systemTemplate: {
          version: 1,
          key:
            progress.stage === 'first-backup'
              ? progress.state === 'complete'
                ? 'activation-first-backup-complete'
                : progress.state === 'failed'
                  ? 'activation-first-backup-failed'
                  : progress.firstRun === 'running'
                    ? 'activation-first-backup-running'
                    : 'activation-first-backup-scheduled'
              : (
                  {
                    'plan-active': 'activation-plan-active',
                    'server-notified': 'activation-server-notified',
                    'preparing-storage': 'activation-preparing-storage',
                  } as const
                )[progress.stage],
          args: { step: progress.step, total: progress.total },
        },
        data: { step: progress.step, total: progress.total, stage: progress.stage, state: progress.state },
        activation: progress,
      });
    } catch (error) {
      this.logger.warn(`Could not announce the cloud backup activation: ${errorMessage(error)}`);
    }
  }

  /** FL-164: remove a key copy Frameleaf Cloud may hold for an earlier key; a failure is only logged. */
  private async deleteStaleEscrow() {
    const { linked } = await readCloudLink(this.gatewayDeps());
    if (!linked) {
      return;
    }
    try {
      const metadata = await this.requireClaim();
      await this.deleteCloudEscrow(metadata.instanceId);
    } catch (error) {
      if (!(error instanceof FrameleafCloudError && error.status === 404)) {
        this.logger.warn(
          `Could not remove the key copy of an earlier key from Frameleaf Cloud: ${errorMessage(error)}`,
        );
      }
    }
  }

  /**
   * FL-164: this server's managed bucket and a key for the claim. A first grant answers with a key; a repeated
   * one does not, and is followed by a rotation. Refusals are answered with what they mean.
   */
  private async managedGrantForSetup(): Promise<{
    leaseId: string;
    connection: CloudBackupConnection;
    state: NonNullable<FrameleafCloudBackup['managed']> & {
      storageId: string;
      location: BackupGrantResponse['location'];
    };
  }> {
    let issued: BackupGrantResponse;
    // FL-1676: writing the claim needs upload credentials, which Frameleaf Cloud issues only under the run lease
    const leaseId = randomUUID();
    try {
      const api = await this.managedApi();
      await this.cloudBackup.acquireLease(api, leaseId, 'backup');
      const recorded = await this.cloudBackup.metadata(api);
      let locationId = recorded?.location.locationId;
      if (!locationId) {
        const catalog = await this.cloudBackup.locations(api);
        try {
          locationId = (await selectBackupLocation(catalog.locations)).locationId;
        } catch {
          throw new ManagedStorageRefusal('No backup location could be reached reliably. Try setup again.', 30_000);
        }
      }
      const grant = await this.cloudBackup.grant(api, locationId, 'upload', leaseId);
      issued = 'capability' in grant ? grant : await this.cloudBackup.rotate(api, 'upload', leaseId);
      if (
        issued.location.locationId !== locationId ||
        issued.storageId !== grant.storageId ||
        issued.bucket !== grant.bucket ||
        issued.region !== grant.region ||
        (recorded &&
          (issued.storageId !== recorded.storageId ||
            issued.bucket !== recorded.bucket ||
            issued.region !== recorded.region))
      ) {
        throw new ManagedStorageRefusal('Frameleaf Cloud offered a different storage binding. Try setup again.', null);
      }
    } catch (error) {
      if (error instanceof FrameleafCloudError) {
        this.logger.warn(
          `Managed backup setup refused by Frameleaf Cloud (status=${error.status ?? 'network'}, code=${error.envelope?.code ?? 'none'}, requestId=${error.envelope?.requestId ?? 'none'})`,
        );
      }
      await this.managedApi()
        .then((api) => this.cloudBackup.releaseLease(api, leaseId))
        .catch(() => {});
      // FC-62: new backup grants are paused; the cloud's own message, as a 503 the page shows whole
      throw pausedException(error) ?? new ConflictException(this.refusalOf(error).message);
    }
    const problem = backupGrantProblem(issued);
    if (problem) {
      throw new ConflictException(problem);
    }
    if (issued.readOnly) {
      throw new ConflictException(
        'Frameleaf-managed storage is read-only for this server right now, so it cannot be set up. Check your plan on your Frameleaf account.',
      );
    }
    return {
      leaseId,
      connection: this.managedConnection(issued, undefined, 'upload', leaseId),
      state: {
        storageId: issued.storageId,
        location: issued.location,
        readOnly: false,
        readOnlyReason: null,
        quotaBytes: issued.quotaBytes,
        checkedAt: new Date().toISOString(),
      },
    };
  }

  /** Own-memory mode: load locally; peers request an authenticated, recipient-encrypted copy. */
  async unlock(dto: CloudBackupUnlockDto): Promise<CloudBackupStatusResponseDto> {
    const keyRevision = this.keyChannel.revision;
    const metadata = await this.requireClaim();
    if (metadata.keyMode !== 'own-memory') {
      throw new BadRequestException('This server keeps its backup key, so there is nothing to unlock.');
    }
    const key = this.parseKey(dto.key);
    if (keyFingerprint(key) !== metadata.keyFingerprint) {
      key.fill(0);
      throw new BadRequestException('This key is for a different bucket.');
    }
    let loaded: boolean;
    let recovery: Buffer | null = null;
    try {
      recovery = this.memoryRecovery(dto.key, key, metadata.instanceId);
      try {
        await loadBackupWorkerIdentity(join(identityDirectory(this.configRepository), INSTANCE_KEY_FILE));
      } catch {
        throw new ConflictException(
          'The backup worker identity is unavailable. Check the private FRAMELEAF_IDENTITY_DIR mount on every application worker, then load the key again.',
        );
      }
      loaded = this.keyChannel.setKey(metadata, key, keyRevision, recovery);
      if (loaded) this.readClientKeys(recovery?.toString() ?? '', key, metadata.instanceId);
    } finally {
      key.fill(0);
      recovery?.fill(0);
    }
    if (!loaded) {
      throw new ConflictException('The backup key was changed or locked during unlock. Load it again if needed.');
    }
    await this.announceKeyVersion(metadata);
    this.logger.log(`Cloud backup key ${metadata.keyFingerprint} loaded into memory`);
    return this.getStatus();
  }

  /**
   * Turn cloud backup off: no more runs. The claim, the key file and everything in the bucket are kept,
   * so the backups stay readable with the recovery kit or key file and setup can claim the bucket again.
   */
  async turnOff(auth: AuthDto): Promise<CloudBackupStatusResponseDto> {
    this.requireEditableConfig();
    const { oldConfig, newConfig } = await this.databaseRepository.withLock(
      DatabaseLock.FrameleafCloudBackup,
      async () => {
        if (await this.activeBucketOperation()) {
          throw new ConflictException('Cancel the running backup before turning cloud backup off.');
        }
        return this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
          const result = await withEffectiveConfigWrite(this.configRepos(), async (repos) => {
            const current = await readConfig(repos);
            const next = structuredClone(current);
            next.frameleafCloud.cloudBackup.enabled = false;
            const saved = await updateConfig(repos, next);
            return { oldConfig: current, newConfig: saved };
          });
          // FL-146 (FL-66): listed in the settings history as a Frameleaf Cloud change, under the same lock
          await recordConfigHistory(this.historyRecorder(), result.oldConfig, result.newConfig, auth.user, {
            kind: 'settings',
            source: 'frameleaf-cloud',
          });
          return result;
        });
      },
    );
    this.clearMemoryKey();
    await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (metadata) {
      await this.reportAgentSettings(metadata.keyMode, false);
    }
    this.logger.log(`Cloud backup turned off by ${auth.user.id}; the bucket and its backups are kept`);

    return this.getStatus();
  }

  /** "Back up now": queue a run, or answer with the one already queued or running. */
  async startRun(auth: AuthDto): Promise<CloudBackupStatusResponseDto> {
    const metadata = await this.requireClaim();
    const { frameleafCloud } = await this.readSettings();
    if (!frameleafCloud.cloudBackup.enabled) {
      throw new BadRequestException('Cloud backup is off. Set it up again to back up.');
    }
    if (metadata.keyMode === 'own-memory' && !(await this.loadKeyOrAsk(metadata))) {
      throw new ConflictException('Load the backup key to back up. This server does not keep it.');
    }
    const created = await this.createOperation(auth.user.id, metadata, 'backup', {});
    // a run already queued or running is the answer; a check, a clean-up or a restore holds the bucket
    if (!created.created && created.activeTask !== 'backup') {
      throw new ConflictException(
        'A cloud backup check, clean-up or restore is running. Back up again when it has finished.',
      );
    }
    return this.getStatus();
  }

  /**
   * FL-164: check the backed-up files now: `sample` fetches this week's 1/52 of them and checks each
   * against its SHA-256; `full` checks every file every kept backup names is there.
   */
  async startVerify(auth: AuthDto, dto: CloudBackupVerifyDto): Promise<CloudBackupStatusResponseDto> {
    const metadata = await this.requireClaim();
    await this.requireKeyForRequest(metadata);
    const created = await this.createOperation(auth.user.id, metadata, 'verify', { depth: dto.depth });
    if (!created.created) {
      throw new ConflictException('Another cloud backup operation is running. Check the backup when it has finished.');
    }
    return this.getStatus();
  }

  /**
   * FL-879: run a restore drill now: a sample taken back from the newest backup into a scratch copy and
   * checked against the library. It changes nothing; the report is kept and signed.
   */
  async startDrill(auth: AuthDto): Promise<CloudBackupStatusResponseDto> {
    const metadata = await this.requireClaim();
    await this.requireKeyForRequest(metadata);
    const created = await this.createOperation(auth.user.id, metadata, 'drill', {});
    if (!created.created) {
      throw new ConflictException('Another cloud backup operation is running. Run the drill when it has finished.');
    }
    return this.getStatus();
  }

  /** FL-879: the restore drills, newest first. */
  async listDrills(): Promise<CloudBackupDrillDto[]> {
    return (await this.drills.list(50)).map((row) => mapDrill(row));
  }

  async getDrill(id: string): Promise<CloudBackupDrillDto> {
    const row = await this.drills.get(id);
    if (!row) throw new NotFoundException('No such restore drill');
    return mapDrill(row);
  }

  /** FL-879: the signed report a finished drill wrote, as a file anyone can check. */
  async getDrillReport(id: string): Promise<SignedDrillReport> {
    const row = await this.drills.get(id);
    if (!row || !row.report || !row.signature || !row.keyFingerprint || !row.signerKey) {
      throw new NotFoundException('This restore drill has no report yet');
    }
    return {
      report: row.report as SignedDrillReport['report'],
      signature: {
        algorithm: 'Ed25519',
        prefix: DRILL_REPORT_SIGNING_PREFIX,
        keyFingerprint: row.keyFingerprint,
        publicKey: row.signerKey,
        value: row.signature,
      },
    };
  }

  /**
   * FL-164: clean up runs past retention by hand. The first request must be a dry run, which counts what
   * would go; the clean-up itself is accepted only after a dry run from the last day with no backup since,
   * and plans again from the bucket as it is then.
   */
  async startPrune(auth: AuthDto, dto: CloudBackupPruneDto): Promise<CloudBackupStatusResponseDto> {
    const metadata = await this.requireClaim();
    await this.requireKeyForRequest(metadata);
    if (!dto.dryRun) {
      const preview = metadata.lastPrune;
      const previewAt = preview?.dryRun ? Date.parse(preview.at) : NaN;
      const backedUpSince = !!metadata.lastSuccessAt && Date.parse(metadata.lastSuccessAt) > previewAt;
      if (Number.isNaN(previewAt) || Date.now() - previewAt > PRUNE_PREVIEW_VALID_MS || backedUpSince) {
        throw new ConflictException('Preview the clean-up first, then remove what it found.');
      }
    }
    const created = await this.createOperation(auth.user.id, metadata, 'prune', { dryRun: dto.dryRun });
    if (!created.created) {
      throw new ConflictException('Another cloud backup operation is running. Clean up when it has finished.');
    }
    return this.getStatus();
  }

  async pauseRun(id: string): Promise<CloudBackupStatusResponseDto> {
    const operation = await this.requireRun(id);
    await this.operations.requestPause(id, operation.ownerId, BUCKET_KINDS);
    return this.getStatus();
  }

  async resumeRun(id: string): Promise<CloudBackupStatusResponseDto> {
    const operation = await this.requireRun(id);
    await this.operations.resume(id, operation.ownerId);
    return this.getStatus();
  }

  async cancelRun(id: string): Promise<CloudBackupStatusResponseDto> {
    const operation = await this.requireRun(id);
    await this.operations.requestCancel(id, operation.ownerId);
    return this.getStatus();
  }

  /**
   * Your own bucket needs a storage address and a bucket whenever cloud backup is on. FL-164: escrow is for
   * a key this server generated, and nothing else.
   */
  @OnEvent({ name: 'ConfigValidate' })
  onConfigValidate({ newConfig }: ArgOf<'ConfigValidate'>) {
    const backup = newConfig.frameleafCloud.cloudBackup;
    if (backup.escrow && backup.keyMode !== 'server') {
      throw new Error('Key escrow is only available when this server generates its own backup key.');
    }
    if (!backup.enabled || backup.target !== 'byo-s3') {
      return;
    }
    if (!backup.s3.endpoint || !backup.s3.bucket) {
      throw new Error('Cloud backup to your own bucket needs a storage address and a bucket name.');
    }
    if (!backup.s3.endpoint.startsWith('https://')) {
      throw new Error('Use an HTTPS storage address.');
    }
  }

  /* ------------------------------------------------------------------ */
  /* FL-164: the schedule and the verification check                      */
  /* ------------------------------------------------------------------ */

  /**
   * One server holds the schedule, as Library Care's does: the one that takes
   * `DatabaseLock.FrameleafCloudBackupCheck` runs the cron that queues scheduled runs and the hourly check
   * that queues a verification when one is due.
   */
  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    const schedule = new ScheduleLock<SystemConfig>({
      database: this.databaseRepository,
      logger: this.logger,
      lock: DatabaseLock.FrameleafCloudBackupCheck,
      setUp: ({ frameleafCloud: { cloudBackup: backup } }) => {
        // FL-362: scheduled runs are started by the one backup schedule (`BackupSequenceService`), after
        // the library data copy and Buddy Backup; only the verification check keeps a timer here.
        this.cronRepository.create({
          name: CLOUD_BACKUP_VERIFY_CRON,
          expression: VERIFY_CHECK_EXPRESSION,
          onTick: () => schedule.tick(() => this.jobRepository.queue({ name: JobName.CloudBackupVerify, data: {} })),
          // FL-1677: the hourly check also carries on a run the upload hours paused
          start: backup.enabled && backup.target !== 'off' && (backup.verifyWeekly || backup.uploadHours.enabled),
        });
      },
    });
    this.schedule = schedule;
    await schedule.start(newConfig);
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    const backup = newConfig.frameleafCloud.cloudBackup;
    if (backup.keyMode !== 'own-memory' || (oldConfig.frameleafCloud.cloudBackup.enabled && !backup.enabled)) {
      this.clearMemoryKey();
    }
    if (!backup.enabled || backup.target === 'off') {
      // FL-2109: the hourly check stops now, so nothing else would ever clear its earlier failures
      void this.jobRepository
        .clearRepeatedFailures(JobName.CloudBackupVerify)
        .catch((error: unknown) => this.logger.warn(`Could not clear old cloud backup check failures: ${error}`));
    }
    if (!this.schedule?.update(newConfig)) {
      return;
    }
    this.cronRepository.update({
      name: CLOUD_BACKUP_VERIFY_CRON,
      expression: VERIFY_CHECK_EXPRESSION,
      // FL-1677: the hourly check also carries on a run the upload hours paused
      start: backup.enabled && backup.target !== 'off' && (backup.verifyWeekly || backup.uploadHours.enabled),
    });
  }

  /**
   * FL-362: what the one backup schedule needs to know. `on`: Cloud Backup is set up and switched on, so
   * a run includes it. `busy`: a backup run is queued or running; one that is paused, or a check or
   * clean-up, does not hold the schedule's run up.
   */
  async sequenceStatus(): Promise<{ on: boolean; busy: boolean }> {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    const { frameleafCloud } = await this.readSettings();
    const settings = frameleafCloud.cloudBackup;
    const on = !!metadata && settings.enabled && settings.target !== 'off';
    if (!on) {
      return { on, busy: false };
    }
    const active = await this.operations.getActiveOfKind(KIND);
    const row = active ? await this.operations.getOfKind(active.id, KIND) : undefined;
    if (!row || taskOf(row) !== 'backup') {
      return { on, busy: false };
    }
    // A run put back to wait (for its key after a restart, or for managed storage) is waiting, not being made: as
    // busy it held the whole schedule, so the local database copy and Buddy Backup stopped running every night.
    const waiting =
      row.status === MediaOperationStatus.Queued && !!row.retryAt && new Date(row.retryAt).getTime() > Date.now();
    const state = runState(row.status as MediaOperationStatus, !!row.pauseRequestedAt);
    return { on, busy: !waiting && (state === 'queued' || state === 'running') };
  }

  /**
   * The schedule's turn (FL-362: called by `BackupSequenceService` when the places before it have
   * finished; the job remains for a queued tick from before): queue a backup run, owned by the first administrator so it shows in their
   * Activity. An operation already queued or running is never duplicated: the run is created under
   * `DatabaseLock.FrameleafCloudBackup` only when no backup operation or restore is unfinished.
   */
  @OnJob({ name: JobName.CloudBackupSchedule, queue: QueueName.BackgroundTask })
  async handleSchedule(): Promise<JobStatus> {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    const { frameleafCloud } = await this.readSettings();
    const settings = frameleafCloud.cloudBackup;
    if (!metadata || !settings.enabled || settings.target === 'off') {
      // FL-2109: turned off, so an earlier failure needs no attention
      await this.jobRepository.clearRepeatedFailures(JobName.CloudBackupSchedule);
      return JobStatus.Skipped;
    }
    const owner = await this.userRepository.getAdmin();
    if (!owner) {
      return JobStatus.Skipped;
    }
    const created = await this.createOperation(owner.id, metadata, 'backup', { scheduled: true });
    if (!created.created) {
      if (created.activeTask !== 'backup') {
        // a check, a clean-up or a restore holds the bucket: the run starts as soon as it has finished
        await this.updateMetadata((current) => ({ ...current, scheduledRunDueAt: new Date().toISOString() }));
        this.logger.log('Scheduled cloud backup waits for the cloud backup operation in progress');
        return JobStatus.Success;
      }
      this.logger.log('Scheduled cloud backup skipped: a backup run is still unfinished');
      return JobStatus.Skipped;
    }
    await this.clearScheduledRunDue();
    return JobStatus.Success;
  }

  /**
   * FL-164: a scheduled run that found the bucket busy starts once the operation holding it has ended,
   * whichever way it ended.
   */
  private async startDueScheduledRun() {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata?.scheduledRunDueAt) {
      return;
    }
    const { frameleafCloud } = await this.readSettings();
    const owner = await this.userRepository.getAdmin();
    if (!owner || !frameleafCloud.cloudBackup.enabled || frameleafCloud.cloudBackup.target === 'off') {
      await this.clearScheduledRunDue();
      return;
    }
    // The operation that held the bucket may only have paused, waited or be retrying: then it still holds
    // it and the run stays due for the next ending. A backup run holding it is the run that was due.
    const created = await this.createOperation(owner.id, metadata, 'backup', { scheduled: true });
    if (created.created || created.activeTask === 'backup') {
      await this.clearScheduledRunDue();
    }
  }

  private async clearScheduledRunDue() {
    await this.updateMetadata(({ scheduledRunDueAt: _due, ...current }) => current);
  }

  /**
   * FL-164: whether the scheduled backup starts within the next hour, when a check would hold it up.
   * FL-426: the schedule runs in the server's chosen time zone.
   */
  private backupStartsSoon(cronExpression: string, now: Date, timeZone: string) {
    try {
      const next = new CronTime(cronExpression, timeZone).sendAt().toMillis();
      return next - now.getTime() < VERIFY_QUIET_MS;
    } catch {
      return false;
    }
  }

  /**
   * The hourly verification check: the monthly full pass when a month has gone by since the last one,
   * else the weekly sample when a week has. It waits while anything else holds the bucket.
   */
  @OnJob({ name: JobName.CloudBackupVerify, queue: QueueName.BackgroundTask })
  async handleVerifyCheck(): Promise<JobStatus> {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    const { frameleafCloud, server } = await this.readSettings();
    const settings = frameleafCloud.cloudBackup;
    if (!metadata || !settings.enabled || settings.target === 'off') {
      // FL-2109: turned off, so an earlier failure needs no attention
      await this.jobRepository.clearRepeatedFailures(JobName.CloudBackupVerify);
      return JobStatus.Skipped;
    }
    await this.resumeAfterUploadHours(metadata, settings.uploadHours, serverTimeZone(server));
    // FL-362: coverage that could not be reported yet is tried again every hour; it never holds the bucket.
    // FL-1769: so are run reports, first, so coverage binds to a run Cloud knows.
    if (metadata.target === 'managed') {
      await this.resendUnreportedRuns().catch((error: unknown) =>
        this.logger.warn(`Could not send the waiting cloud backup run reports: ${errorMessage(error)}`),
      );
      await this.coverage.publishDue();
    }
    const now = new Date();
    // a check that failed waits a day before the next try, whichever kind it was
    const lastVerify = metadata.lastVerify;
    if (lastVerify?.status === 'failed' && now.getTime() - Date.parse(lastVerify.at) < VERIFY_FAILED_BACKOFF_MS) {
      return JobStatus.Skipped;
    }
    // and none starts in the hour before the scheduled backup, which it would hold up
    if (this.backupStartsSoon(settings.schedule.cronExpression, now, serverTimeZone(server))) {
      return JobStatus.Skipped;
    }
    const depth = verificationDue(
      {
        verifyWeekly: settings.verifyWeekly,
        lastFullAt: metadata.lastFullVerifyAt,
        lastSampleAt: lastVerify?.status === 'failed' ? null : lastVerify?.at,
      },
      now,
    );
    if (!depth) {
      // FL-2109: this hour's check worked and found nothing due, so one that failed earlier needs no attention
      await this.jobRepository.clearRepeatedFailures(JobName.CloudBackupVerify);
      return JobStatus.Skipped;
    }
    const owner = await this.userRepository.getAdmin();
    if (!owner) {
      return JobStatus.Skipped;
    }
    const created = await this.createOperation(owner.id, metadata, 'verify', { depth, scheduled: true });
    return created.created ? JobStatus.Success : JobStatus.Skipped;
  }

  /**
   * Create a `cloud_backup` operation, unless a backup operation or a restore is unfinished. Answers which
   * kind holds the bucket when it was not created.
   */
  private async createOperation(
    ownerId: string,
    metadata: FrameleafCloudBackup,
    task: BackupTask,
    options: { scheduled?: boolean; depth?: 'sample' | 'full'; dryRun?: boolean },
  ): Promise<{ created: true } | { created: false; activeTask: BackupTask | 'restore' }> {
    const label = task === 'prune' && options.dryRun ? `${TASK_LABEL.prune} preview` : TASK_LABEL[task];
    const result =
      task === 'backup'
        ? emptyRunResult()
        : task === 'verify'
          ? emptyVerifyResult(options.depth ?? 'sample', new Date())
          : task === 'drill'
            ? { task: 'drill', checked: 0 }
            : emptyPruneResult(!!options.dryRun);
    const outcome = await this.operations.createExclusive(
      {
        ownerId,
        kind: KIND,
        // Done by this server's own workers, straight against the claimed bucket.
        destination: MediaOperationDestination.Local,
        destinationDetail: null,
        label,
        assetId: null,
        resultAssetId: null,
        retryOfId: null,
        projectId: null,
        revisionId: null,
        snapshot: {
          version: 1,
          bucketRef: metadata.bucketRef,
          keyFingerprint: metadata.keyFingerprint,
          task,
          scheduled: !!options.scheduled,
          ...(options.depth && { depth: options.depth }),
          ...(task === 'prune' && { dryRun: !!options.dryRun }),
        },
        settings: { bucket: metadata.bucket },
        estimate: null,
        result: result as unknown as Record<string, unknown>,
        totalUnits: null,
      },
      DatabaseLock.FrameleafCloudBackup,
      { alsoKinds: [RESTORE_KIND] },
    );
    if ('created' in outcome) {
      return { created: true };
    }
    const active = await this.operations.getOfKind(outcome.active.id, KIND);
    return { created: false, activeTask: active ? taskOf(active) : 'restore' };
  }

  /** Only the live requesting worker can authenticate and decrypt this response. */
  @OnEvent({ name: 'CloudBackupKeyShare', server: true })
  async onKeyShare(share: ArgOf<'CloudBackupKeyShare'>) {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (metadata?.keyMode !== 'own-memory' || this.stopping) {
      return;
    }
    const discovery = this.keyDiscoveryFor(metadata);
    const accepted = await this.keyChannel
      .accept(share, metadata, (key, recovery, minimumVersion) => {
        const required = Math.max(
          minimumVersion,
          discovery.requiredVersion,
          this.clientKeys.get(metadata.keyFingerprint)?.current ?? 0,
        );
        if (!recovery) {
          if (required || this.clientKeys.has(metadata.keyFingerprint)) throw new Error('Missing client backup roots');
          return;
        }
        const file = recovery.toString();
        const embedded = parseBackupKey(file);
        try {
          if (!embedded.equals(key)) throw new Error('Backup recovery key mismatch');
          const client = this.readClientKeys(file, key, metadata.instanceId, false);
          if ((client?.current ?? 0) < required) throw new Error('Outdated client backup roots');
        } finally {
          embedded.fill(0);
        }
      })
      .catch(() => false);
    const key = this.keyChannel.getKey(metadata);
    if (accepted && key) {
      const recovery = this.keyChannel.getRecovery(metadata);
      if (recovery) this.readClientKeys(recovery.toString(), key, metadata.instanceId);
      this.wakeKeyWaiters();
    }
  }

  @OnEvent({ name: 'CloudBackupKeyUpdate', server: true })
  async onKeyUpdate(update: ArgOf<'CloudBackupKeyUpdate'>) {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (metadata?.keyMode !== 'own-memory' || this.stopping) return;
    if (!this.keyChannel.getKey(metadata) && !this.keyChannel.hasRequest(metadata)) return;
    const discovery = this.keyDiscoveryFor(metadata);
    const version = await this.keyChannel.acceptUpdate(update, metadata).catch(() => null);
    if (!version || this.stopping || (!this.keyChannel.getKey(metadata) && !this.keyChannel.hasRequest(metadata)))
      return;
    if (discovery !== this.keyDiscoveryFor(metadata)) return;
    if (version <= (this.clientKeys.get(metadata.keyFingerprint)?.current ?? 0)) return;
    discovery.requiredVersion = Math.max(discovery.requiredVersion, version);
    await this.requestKey(metadata);
  }

  private async announceKeyVersion(
    binding: Pick<FrameleafCloudBackup, 'instanceId' | 'bucketRef' | 'keyFingerprint'>,
    revision = this.keyChannel.revision,
  ) {
    const version = this.clientKeys.get(binding.keyFingerprint)?.current;
    if (!version || this.stopping || revision !== this.keyChannel.revision) return;
    const update = await this.keyChannel.update(binding, version).catch(() => null);
    if (update && !this.stopping && revision === this.keyChannel.revision)
      this.websocketRepository.serverSend('CloudBackupKeyUpdate', update);
  }

  private wakeKeyWaiters() {
    for (const wake of this.keyWaiters) {
      wake();
    }
  }

  /** The private instance identity authorizes a recipient; a database fingerprint never does. */
  @OnEvent({ name: 'CloudBackupKeyRequest', server: true })
  async onKeyRequest(request: ArgOf<'CloudBackupKeyRequest'>) {
    const revision = this.keyChannel.revision;
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (metadata?.keyMode !== 'own-memory' || this.stopping) {
      return;
    }
    const share = await this.keyChannel.share(request, metadata).catch(() => null);
    if (share && !this.stopping && revision === this.keyChannel.revision) {
      await this.announceKeyVersion(metadata, revision);
      if (!this.stopping && revision === this.keyChannel.revision)
        this.websocketRepository.serverSend('CloudBackupKeyShare', share);
    }
  }

  /* ------------------------------------------------------------------ */
  /* The worker                                                          */
  /* ------------------------------------------------------------------ */

  /** Every worker that starts asks the others for an own-memory key they may hold. */
  @OnEvent({ name: 'AppBootstrap' })
  async onBootstrapAskForKey() {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (metadata?.keyMode === 'own-memory') {
      await this.requestKey(metadata);
    }
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.stopping = false;
    this.tickHandle ??= setInterval(() => this.tick(), CLOUD_BACKUP_TICK_MS);
    this.tick();
  }

  /** Stop taking work and let the file in hand land; the run in hand is handed back for the next worker (`run`). */
  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.stopping = true;
    await this.schedule?.stop();
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = undefined;
    }
    try {
      await this.active;
    } finally {
      this.keyChannel.close();
      this.clientKeys.clear();
      this.importedHistory.clear();
      this.clearOperationKeys();
      this.wakeKeyWaiters();
    }
  }

  tick() {
    if (this.active || this.stopping) {
      return;
    }
    this.active = this.drain()
      .catch((error) => this.logger.warn(`Cloud backup worker failed: ${errorMessage(error)}`))
      .finally(() => {
        this.active = undefined;
      });
  }

  /** Lapsed claims are recovered by `MediaOperationSweepService`, for every kind, not here. */
  async drain(): Promise<void> {
    // A run the lease sweep failed, or one removed, leaves its manifest running: end it and its entries,
    // at most once a minute.
    if (Date.now() - this.lastAbandonedSweepAt >= ABANDONED_SWEEP_INTERVAL_MS) {
      this.lastAbandonedSweepAt = Date.now();
      const ended = await this.index.endAbandonedManifests();
      if (ended > 0) {
        this.logger.log(`Ended ${ended} cloud backup manifest(s) whose run is over`);
      }
    }
    while (!this.stopping) {
      const claim = await this.operations.claimNext({
        kinds: BUCKET_KINDS,
        workerId: this.workerId,
        leaseMs: CLOUD_BACKUP_LEASE_MS,
      });
      if (!claim) {
        return;
      }
      await this.run(claim.operation, claim.claimToken);
    }
  }

  async run(operation: MediaOperation, claimToken: string): Promise<void> {
    return withOperationExecution(
      {
        renew: () =>
          this.operations.heartbeat(operation.id, claimToken, CLOUD_BACKUP_LEASE_MS, { requireActiveClaim: true }),
        leaseMs: CLOUD_BACKUP_LEASE_MS,
        stopped: () => this.stopping,
      },
      async () => {
        try {
          await this.runClaim(operation, claimToken);
        } finally {
          // Stopped mid-run (an upgrade, a restart): hand the run back now so the next worker resumes it from its
          // checkpoint. Left to lapse, the lease sweep fails this kind outright. A run that settled itself no
          // longer holds this claim, so this changes nothing for it.
          if (executionSignal()?.reason instanceof OperationClaimLostError) {
            // ended for its claim after its last step, so nothing there settled it
            await settleOperationStop(this.operations, operation, claimToken).catch((error) =>
              this.logger.warn(`Cloud backup run ${operation.id} was not handed back: ${error}`),
            );
          }
          if (this.stopping) {
            await this.operations
              .requeue(operation.id, claimToken, { delayMs: 0, returnAttempt: true, requireActiveClaim: true })
              .catch((error) => this.logger.warn(`Cloud backup run ${operation.id} was not handed back: ${error}`));
          }
        }
      },
    )
      .finally(() => this.clearOperationKeys())
      .finally(() => this.releaseLease());
  }

  /**
   * FL-1676: take Frameleaf Cloud's run lease for an operation that writes or cleans up. The lease id is the
   * operation's, so a claim resumed after a restart asks for the same lease and is answered with it.
   */
  private async holdLease(api: ManagedBackupApi, operationId: string, kind: 'backup' | 'prune') {
    if (this.lease?.leaseId === operationId) {
      return this.lease.leaseId;
    }
    await this.releaseLease();
    const taken = await this.cloudBackup.acquireLease(api, operationId, kind);
    const lost = new AbortController();
    const timer = setInterval(() => {
      // Only Frameleaf Cloud saying so ends the run. A dropped connection is tried again at the next beat; if it
      // lasts past the lease's life, the next answer says the lease is lost.
      this.cloudBackup.heartbeatLease(api, taken.leaseId).catch((error: unknown) => {
        if (cloudErrorCode(error) === 'lease-lost' && this.lease?.leaseId === taken.leaseId) {
          lost.abort(new ManagedBackupAuthorizationError(managedBackupRefusal(error).message, MANAGED_RETRY_MS));
        }
      });
    }, taken.heartbeatAfterSec * 1000);
    timer.unref();
    this.lease = { leaseId: taken.leaseId, timer, lost };
    return taken.leaseId;
  }

  /** Give the lease back, so the next run need not wait for it to run out. Never fails the caller. */
  private async releaseLease() {
    const held = this.lease;
    if (!held) {
      return;
    }
    this.lease = undefined;
    clearInterval(held.timer);
    try {
      await this.cloudBackup.releaseLease(await this.managedApi(), held.leaseId);
    } catch (error) {
      this.logger.warn(`Could not give the cloud backup run lease back: ${errorMessage(error)}`);
    }
  }

  /**
   * FL-1676: this server's repository in the bucket an operation opened, with its index loaded. With
   * `create`, a first backup starts it; anything else needs one to be there.
   */
  private async openRepository(
    bucket: { connection: CloudBackupConnection },
    options: { create?: boolean } = {},
  ): Promise<Repository> {
    const { connection } = bucket;
    if (!connection.vaultId || !connection.recoveryKeys) {
      throw new Error('Load the complete backup recovery key file to use this backup.');
    }
    const repository = await openVault(
      this.store.store(connection, connection.vaultId),
      { current: connection.recoveryKeyVersion ?? 1, keys: connection.recoveryKeys },
      options,
    );
    await repository.loadIndex();
    return repository;
  }

  /**
   * FL-1676: one kept backup of an opened bucket: the snapshot (checked against the signed history when the
   * history names it), its catalog, and a reader that brings a file out of it to a new path.
   */
  private async openSnapshot(
    bucket: { connection: CloudBackupConnection },
    manifestKey: string,
    repository?: Repository,
  ) {
    const named = parseSnapshotObjectKey(manifestKey);
    if (!named || named.vaultId !== bucket.connection.vaultId) {
      throw new Error('This is not one of this server’s backups.');
    }
    const opened = repository ?? (await this.openRepository(bucket));
    const snapshot = await readVaultSnapshot(opened, named.key, bucket.connection.trustedManifests?.[manifestKey]);
    const manifest = await readVaultCatalog(opened, snapshot);
    if (manifest.instanceId !== bucket.connection.vaultId) {
      throw new Error('Backup manifest belongs to another vault');
    }
    return { repository: opened, snapshot, manifest, read: this.vaultReader(opened, snapshot, manifest) };
  }

  /** Brings a backed-up file to a path that does not exist yet; one whose bytes are not what was asked for is refused. */
  private vaultReader(repository: Repository, snapshot: Snapshot, manifest: CloudBackupManifest): BackupObjectReader {
    // FL-1033: files this backup holds as JPEG XL are turned back into themselves as they are brought out
    const transformed = new Map<string, CloudBackupManifestFile>();
    for (const file of catalogFiles(manifest)) {
      if (file.transform && file.objectKey) {
        transformed.set(file.objectKey, file);
      }
    }
    return async (key, destination, sha256) => {
      const written = await restoreVaultFile(
        repository,
        snapshot,
        key,
        destination,
        executionSignal(),
        transformed.get(key),
      );
      if (written.sha256 !== sha256) {
        await rm(destination, { force: true });
        throw new VaultFileError('damaged', key);
      }
      return written;
    };
  }

  private async runClaim(operation: MediaOperation, claimToken: string): Promise<void> {
    if (operation.kind === RESTORE_KIND) {
      await this.runRestore(operation, claimToken);
    } else {
      switch (taskOf(operation)) {
        case 'verify': {
          await this.runVerify(operation, claimToken);
          break;
        }
        case 'prune': {
          await this.runPrune(operation, claimToken);
          break;
        }
        case 'drill': {
          await this.runDrill(operation, claimToken);
          break;
        }
        case 'backup': {
          await this.runBackup(operation, claimToken);
          // FL-879: a scheduled backup that finished starts the monthly restore drill when one is due
          await this.startDueDrill(operation).catch((error: unknown) =>
            this.logger.warn(`Could not start the restore drill: ${errorMessage(error)}`),
          );
          break;
        }
      }
    }
    if (operation.kind === RESTORE_KIND || taskOf(operation) !== 'backup') {
      await this.startDueScheduledRun().catch((error: unknown) =>
        this.logger.warn(`Could not start the scheduled cloud backup: ${errorMessage(error)}`),
      );
    }
    // FL-879: a scheduled backup run takes precedence; a held drill starts after whatever ended here
    await this.startHeldDrill().catch((error: unknown) =>
      this.logger.warn(`Could not start the restore drill: ${errorMessage(error)}`),
    );
  }

  private async runBackup(operation: MediaOperation, claimToken: string): Promise<void> {
    const progress: Run['progress'] = { result: parseRunResult(operation.result) };
    try {
      await this.process(operation, claimToken, progress);
    } catch (error) {
      if (await this.settleBackupStop(operation, claimToken, error)) return;
      if (await this.waitForManagedRenewal(operation, claimToken, error)) return;
      const message = errorMessage(error);
      if (progress.completed) {
        // FL-1769: the backup is stored, recorded complete and reported as succeeded. A step after that
        // failing (closing the operation, say) leaves the claim to lapse; the next claim finishes it again.
        this.logger.error(`Cloud backup run ${operation.id} was stored, but finishing it failed: ${message}`);
        return;
      }
      this.logger.error(`Cloud backup run ${operation.id} failed: ${message}`);
      const failure = { error: message, errorCode: 'cloud_backup_failed' };
      const outcome =
        error instanceof ManagedBackupAuthorizationError
          ? await this.operations.fail(operation.id, claimToken, failure, { retry: false, requireActiveClaim: true })
          : await this.operations.fail(operation.id, claimToken, failure);
      if (outcome === 'failed') {
        await this.endManifest(progress.result, 'failed');
        await this.recordRun(operation, progress.result, 'failed', message);
        // FL-362: Frameleaf Cloud hears of the failed run too, and of its coverage with nothing committed
        const reported = await this.reportManagedRun(operation, progress.result, 'failed');
        await this.publishCoverage(operation, progress.result, false, reported);
        this.notify({
          level: NotificationLevel.Error,
          title: 'Cloud backup failed',
          description: `The last cloud backup stopped: ${message}`,
          systemTemplate: { version: 1, key: 'cloud-backup-failed', args: { error: message } },
          dedupeKey: 'cloud-backup:failed',
          dedupeDays: 1,
          job: { id: operation.id, type: 'cloud-backup-run', actions: ['retry'] },
        });
      }
    }
  }

  /**
   * One claim of a run, from wherever its result says it got to (FL-1676). The backup's name is chosen on
   * the first claim and kept, so every claim works towards the same backup. A claim that stops before the
   * backup is stored leaves nothing behind but what the engine stored, which the next claim adopts and does
   * not send again; one that stops after it was stored goes on to record it.
   */
  private async process(operation: MediaOperation, claimToken: string, progress: Run['progress']) {
    const { id } = operation;
    const opened = await this.openBucket(operation, claimToken, () =>
      this.recordRun(operation, progress.result, 'waiting-for-key'),
    );
    if (!opened) {
      return;
    }
    const { metadata, settings, connection, bucketKey } = opened;
    if (opened.readOnly) {
      // Nothing is uploaded and nothing on this server is touched; restores keep working.
      throw new Error(
        `Frameleaf-managed storage is read-only for this server${readOnlyReason(metadata)}, so backups are paused. Your library is untouched and restores keep working.`,
      );
    }
    const run: Run = {
      id,
      claimToken,
      operation,
      metadata,
      connection,
      bucketKey,
      progress,
      clientKeys: opened.clientKeys,
      eligibleOwners: null,
      decided: false,
    };

    const running = await this.operations.reportProgress(id, claimToken, {
      status: MediaOperationStatus.Rendering,
      processedUnits: progress.result.assets,
      totalUnits: progress.result.total,
      progress: runProgress(progress.result),
    });
    if (!running) {
      // Cancelled between the claim and this write, or the claim is gone.
      await this.operations.acknowledgeCancel(id, claimToken, { released: false });
      return;
    }

    // Everything is encrypted on this server: never back up without the recovery keyring's roots.
    if (!run.clientKeys) throw new Error('Load the complete backup recovery key file before starting a new backup.');
    if (run.progress.result.manifestKey && !parseSnapshotObjectKey(run.progress.result.manifestKey))
      throw new Error(
        'This unfinished backup was started by an older version of Frameleaf. Cancel it and back up again.',
      );
    // FL-1677: the upload speed limit as set when the run started
    const limit = settings.uploadLimit;
    opened.connection.uploadLimit = () => (limit.enabled ? limit.mbps * 125_000 : null);
    const repository = await this.openRepository(opened, { create: true });
    await this.openManifest(run);
    await this.recordRun(operation, progress.result, 'running');
    await this.decide(run, opened.licence);

    // A pause withdrawn while the engine was stopping answers "carry on" with nothing stored: back up again, so a
    // run can never finish without its snapshot.
    while (progress.result.phase === 'database' || progress.result.phase === 'assets') {
      if (!(await this.backUpToVault(run, repository, settings))) {
        return;
      }
    }
    if (progress.result.phase === 'manifest' && !(await this.recordStoredBackup(run, repository))) {
      return;
    }
    await this.finish(run);
  }

  /**
   * FL-164: open the claimed bucket for one operation: the claim and the key checked, the connection made
   * (for Frameleaf-managed storage, with a key rotated for this operation only) and the bucket's claim read
   * again. Answers null when the operation was handed back to wait (an own-memory key not loaded here, or
   * managed storage asking to wait); `waiting` records why, for a backup run.
   */
  private async openBucket(
    operation: MediaOperation,
    claimToken: string,
    waiting: () => Promise<void>,
  ): Promise<OpenedBucket | null> {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    const snapshot = operation.snapshot as { bucketRef?: string; keyFingerprint?: string };
    if (!metadata || metadata.bucketRef !== snapshot.bucketRef || metadata.keyFingerprint !== snapshot.keyFingerprint) {
      throw new Error('The backup bucket changed since this was queued. Start again.');
    }
    const { frameleafCloud } = await this.readSettings();
    const settings = frameleafCloud.cloudBackup;
    // turning cloud backup off stops runs, checks and clean-ups; the bucket stays readable for a restore
    if (operation.kind === KIND && (!settings.enabled || settings.target === 'off')) {
      throw new Error('Cloud backup is off.');
    }

    const bucketKey = await this.loadKey(metadata, true);
    if (!bucketKey) {
      if (metadata.keyMode !== 'own-memory') {
        throw new Error(
          'The backup key file is missing from this server. Restore it from the key file or recovery kit.',
        );
      }
      // Own-memory key not loaded here: ask the other workers, and wait without failing.
      await this.requestKey(metadata);
      await waiting();
      this.notify({
        level: NotificationLevel.Warning,
        title: 'Cloud backup is waiting for its key',
        description: 'This server does not keep the backup key. Load it in Settings › Frameleaf Cloud › Cloud backup.',
        systemTemplate: { version: 1, key: 'cloud-backup-key-locked', args: {} },
        dedupeKey: 'cloud-backup:key-locked',
        dedupeDays: 1,
        job: { id: operation.id, type: 'cloud-backup-run', actions: ['pause', 'cancel'] },
      });
      await this.operations.requeue(operation.id, claimToken, {
        delayMs: CLOUD_BACKUP_KEY_WAIT_MS,
        returnAttempt: true,
      });
      return null;
    }

    const clientKeys = structuredClone(this.clientKeys.get(metadata.keyFingerprint));
    const importedHistory = this.importedHistory.get(metadata.keyFingerprint);
    let connection: CloudBackupConnection;
    let readOnly = false;
    let current = metadata;
    // FL-362: who the licence covers, from the grant rotated for this operation; your own bucket has no gate
    let licence: BackupLicenceScope = { scope: 'own-bucket' };
    if (metadata.target === 'managed') {
      const opened = await this.openManaged(metadata, operation, claimToken);
      if (!opened) {
        return null;
      }
      connection = opened.connection;
      licence = opened.coverage;
      readOnly = opened.managed.readOnly;
      // FL-301: the grant just issued decides the read-only state and its wording, not the one last saved
      current = { ...metadata, managed: opened.managed };
    } else {
      connection = this.ownBucketConnection(metadata, settings);
    }

    // The claim is read again on every operation: a bucket another server claimed since, or one emptied or
    // recreated (its index would no longer match it), is refused rather than used.
    const marker = await this.store.readMarker(connection, metadata.keyFingerprint);
    if (marker.instanceId !== metadata.instanceId) {
      throw new Error('This bucket is now claimed by another Frameleaf server. Set up cloud backup again.');
    }
    // FL-1676: the repository sits under the claim's instance id and opens with the recovery keyring's roots
    connection.vaultId = metadata.instanceId;
    connection.recoveryKeys = clientKeys?.keys;
    connection.recoveryKeyVersion = clientKeys?.current;
    await this.attachClientHistory(connection, metadata, importedHistory);
    return {
      bucketRef: metadata.bucketRef,
      metadata: current,
      settings,
      connection,
      bucketKey,
      readOnly,
      clientKeys,
      licence,
    };
  }

  /** Your own bucket, as the settings name it; it must still be the bucket this server claimed. */
  private ownBucketConnection(
    metadata: FrameleafCloudBackup,
    settings: SystemConfig['frameleafCloud']['cloudBackup'],
  ): CloudBackupConnection {
    if (settings.target !== 'byo-s3') {
      throw new Error('The bucket in the settings is not the one this server claimed. Set up cloud backup again.');
    }
    if (bucketRef(settings.s3.endpoint, settings.s3.bucket) !== metadata.bucketRef) {
      throw new Error('The bucket in the settings is not the one this server claimed. Set up cloud backup again.');
    }
    if (!settings.s3.secretAccessKey) {
      throw new Error('The bucket’s secret access key is not stored on this server.');
    }
    return {
      vaultId: metadata.instanceId,
      recoveryKeys: this.clientKeys.get(metadata.keyFingerprint)?.keys,
      recoveryKeyVersion: this.clientKeys.get(metadata.keyFingerprint)?.current,
      endpoint: settings.s3.endpoint,
      region: signingRegion(settings.s3.endpoint, settings.s3.region),
      bucket: settings.s3.bucket,
      accessKeyId: settings.s3.accessKeyId,
      secretAccessKey: settings.s3.secretAccessKey,
    };
  }

  /**
   * Frameleaf-managed storage for one operation: an expiring session renewed in memory. A refusal
   * Frameleaf Cloud asks to wait out (a rate limit, a region without storage, an
   * unreachable cloud, an unlinked server) hands the operation back to wait; any other stops it with its
   * reason, and a suspected copy of this server also tells the administrators.
   */
  private async openManaged(
    metadata: FrameleafCloudBackup,
    operation: MediaOperation,
    claimToken: string,
  ): Promise<{
    connection: CloudBackupConnection;
    managed: FrameleafCloudBackupManaged;
    coverage: BackupGrantResponse['coverage'];
  } | null> {
    let grant: BackupGrantResponse;
    let deleting: BackupGrantResponse | undefined;
    let leaseId: string | undefined;
    const authority = this.backupOperation(operation);
    try {
      grant = await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudBackup, async () => {
        const api = await this.managedApi();
        // FL-1676: uploads and clean-ups run under Frameleaf Cloud's run lease; reads need none
        if (authority !== 'restore') {
          leaseId = await this.holdLease(api, operation.id, authority === 'prune' ? 'prune' : 'backup');
        }
        // A clean-up writes the packs it keeps and deletes the rest: one session may write, the other delete.
        if (authority === 'prune') {
          deleting = await this.cloudBackup.rotate(api, 'prune', leaseId);
          return this.cloudBackup.rotate(api, 'upload', leaseId);
        }
        return this.cloudBackup.rotate(api, authority, leaseId);
      });
    } catch (error) {
      const refusal = this.refusalOf(error);
      await this.updateMetadata((current) => ({
        ...current,
        managed: {
          readOnly: current.managed?.readOnly ?? false,
          readOnlyReason: current.managed?.readOnlyReason ?? null,
          quotaBytes: current.managed?.quotaBytes ?? 0,
          ...current.managed,
          checkedAt: new Date().toISOString(),
          refusal: refusal.message,
        },
      }));
      if (refusal.cloneSuspected) {
        this.notify({ ...CLONE_SUSPECTED_NOTICE, type: NotificationType.SystemMessage });
      }
      if (refusal.retryAfterMs === null) {
        throw new Error(refusal.message, { cause: error });
      }
      this.logger.warn(`Cloud backup operation ${operation.id} waits for managed storage: ${refusal.message}`);
      await this.operations.requeue(operation.id, claimToken, { delayMs: refusal.retryAfterMs, returnAttempt: true });
      return null;
    }
    this.validateManagedBinding(grant, metadata);
    const connection =
      grant.readOnly && authority !== 'restore'
        ? null
        : this.managedConnection(grant, metadata, authority === 'prune' ? 'upload' : authority, leaseId);
    if (connection && deleting) {
      connection.managedDeleteCredentials = managedBackupSession(deleting, 'prune', async () =>
        this.cloudBackup.rotate(await this.managedApi(), 'prune', leaseId),
      );
    }
    const problem = backupGrantProblem(grant);
    if (problem) {
      throw new Error(problem);
    }
    const managedOf = (current: FrameleafCloudBackup): FrameleafCloudBackupManaged => ({
      ...current.managed,
      ...(current.managed?.storageId && { storageId: grant.storageId }),
      location: grant.location,
      readOnly: grant.readOnly,
      readOnlyReason: grant.readOnly ? (grant.readOnlyReason ?? current.managed?.readOnlyReason ?? null) : null,
      quotaBytes: grant.quotaBytes,
      checkedAt: new Date().toISOString(),
      refusal: undefined,
    });
    let managed = managedOf(metadata);
    await this.updateMetadata((current) => {
      managed = managedOf(current);
      return { ...current, managed };
    });
    if (!connection)
      throw new Error(
        `Frameleaf-managed storage is read-only for this server${readOnlyReason({ ...metadata, managed })}, so backups are paused. Your library is untouched and restores keep working.`,
      );
    return { connection, managed, coverage: grant.coverage };
  }

  private backupOperation(operation: MediaOperation): BackupOperation {
    const task = taskOf(operation);
    return operation.kind === RESTORE_KIND ||
      task === 'verify' ||
      task === 'drill' ||
      (task === 'prune' && (operation.snapshot as { dryRun?: boolean }).dryRun !== false)
      ? 'restore'
      : task === 'prune'
        ? 'prune'
        : 'upload';
  }

  private transferResult(_operation: MediaOperation, result: object): Record<string, unknown> {
    return { ...result };
  }

  /** The connection captures one complete session for each signed request. */
  private managedConnection(
    grant: BackupGrantResponse,
    metadata?: FrameleafCloudBackup,
    operation: BackupOperation = 'restore',
    leaseId?: string,
  ): CloudBackupConnection {
    this.validateManagedBinding(grant, metadata);
    const keys = metadata ? this.clientKeys.get(metadata.keyFingerprint) : undefined;
    return {
      vaultId: metadata?.instanceId,
      recoveryKeys: keys?.keys,
      recoveryKeyVersion: keys?.current,
      endpoint: grant.endpoint.replace(/\/+$/, ''),
      region: grant.region,
      bucket: grant.bucket,
      accessKeyId: grant.capability.credentials.accessKeyId,
      secretAccessKey: grant.capability.credentials.secretAccessKey,
      sessionToken: grant.capability.credentials.sessionToken,
      managedCredentials: managedBackupSession(grant, operation, async () =>
        this.cloudBackup.rotate(await this.managedApi(), operation, leaseId),
      ),
    };
  }

  private validateManagedBinding(grant: BackupGrantResponse, metadata?: FrameleafCloudBackup) {
    if (!metadata) {
      return;
    }

    const sameIdentity = metadata.managed?.storageId
      ? grant.storageId === metadata.managed.storageId &&
        managedStorageRef(grant.storageId) === metadata.bucketRef &&
        grant.location.locationId === metadata.managed.location?.locationId
      : // Legacy claims keep their address-based index, but still require the recorded bucket and region below.
        metadata.bucketRef.startsWith('https://') && metadata.bucketRef.endsWith(`/${metadata.bucket}`);
    const sameLocation =
      !metadata.managed?.location || grant.location.locationId === metadata.managed.location.locationId;
    if (!sameIdentity || !sameLocation || grant.bucket !== metadata.bucket || grant.region !== metadata.region) {
      throw new Error(
        'Frameleaf Cloud offered a different storage binding than the one this server claimed. Set up cloud backup again.',
      );
    }
  }

  /**
   * FL-164: Frameleaf Cloud's API and an instance token for it, for the backup routes. Refused without a
   * link, and while Frameleaf Cloud suspects a copy of this server (a check-in said so): backup storage is
   * not asked for at all until that is resolved.
   */
  private async managedApi(): Promise<ManagedBackupApi> {
    const { cloudUrl, link, linked } = await readCloudLink(this.gatewayDeps());
    if (!cloudUrl || !linked || !link?.instanceId) {
      throw new ManagedStorageRefusal(
        'This server is not linked to Frameleaf Cloud, so managed backups are paused until it is linked again.',
        MANAGED_UNLINKED_RETRY_MS,
      );
    }
    if (link.heartbeat?.cloneSuspected) {
      throw new ManagedStorageRefusal(managedBackupRefusal(cloneSuspectedError()).message, null, true);
    }
    const document = await this.frameleafCloudRepository.discovery(cloudUrl);
    await loadInstanceIdentity(this.gatewayDeps());
    const token = await this.frameleafCloudRepository.accessToken(
      document,
      link.instanceId,
      document.api,
      this.instanceIdentityRepository.currentSigner(),
    );
    return { api: document.api, token };
  }

  /** What a refusal of managed storage means, and how long to wait before asking again (null: don't). */
  private refusalOf(error: unknown): { message: string; retryAfterMs: number | null; cloneSuspected: boolean } {
    if (error instanceof ManagedStorageRefusal) {
      return { message: error.message, retryAfterMs: error.retryAfterMs, cloneSuspected: error.cloneSuspected };
    }
    if (!(error instanceof FrameleafCloudError)) {
      throw error;
    }
    const refusal = managedBackupRefusal(error);
    const retryAfterMs = refusal.retry
      ? Math.max(60_000, (refusal.retryAfterSeconds ?? MANAGED_RETRY_MS / 1000) * 1000)
      : null;
    return { message: refusal.message, retryAfterMs, cloneSuspected: refusal.cloneSuspected };
  }

  /** FL-164: tell Frameleaf Cloud the key mode and whether a schedule is on; a failure never stops the caller. */
  private async reportAgentSettings(keyMode: CloudBackupKeyMode, scheduleEnabled: boolean) {
    const { linked } = await readCloudLink(this.gatewayDeps());
    if (!linked) {
      return;
    }
    try {
      await this.cloudBackup.putSettings(await this.managedApi(), { keyMode, scheduleEnabled });
    } catch (error) {
      this.logger.warn(`Could not tell Frameleaf Cloud about the cloud backup settings: ${errorMessage(error)}`);
    }
  }

  /**
   * FL-164: a managed run's telemetry (counts, bytes, times), never a path; a failure is only logged. FL-362:
   * a legacy run names its manifest (`m/<basic ISO>.json.gz`) so coverage can bind to it; an older Frameleaf
   * Cloud refuses that key, and then hears of the run once more without it. Answers what was reported.
   */
  private async reportManagedRun(
    operation: MediaOperation,
    result: CloudBackupRunResult,
    status: 'succeeded' | 'failed' | 'cancelled',
  ): Promise<{ outcome: RunReportOutcome; report: BackupRunReport | null }> {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (metadata?.target !== 'managed') {
      return { outcome: 'not-reported', report: null };
    }
    const report: BackupRunReport = {
      runId: operation.id,
      status,
      startedAt: asIso(operation.createdAt) ?? new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      bytesUploaded: result.bytesUploaded,
      objectsUploaded: result.uploaded,
      objectsSkipped: result.skipped,
      // FL-1676: the name of the backup a finished run stored
      manifestKey:
        status === 'succeeded' && result.manifestKey && BACKUP_SNAPSHOT_KEY.test(result.manifestKey)
          ? result.manifestKey
          : null,
      errorCode: status === 'failed' ? 'cloud_backup_failed' : null,
    };
    const sent = await this.sendRunReport(report);
    if (sent.outcome === 'not-reported') {
      // FL-1769: kept until Cloud has it; the hourly check sends it again, not only coverage's re-report
      await this.keepUnreportedRun(report);
    } else {
      await this.dropUnreportedRun(report.runId);
    }
    return sent;
  }

  /**
   * FL-1769: one run report, tried up to `RUN_REPORT_ATTEMPTS` times with backoff on a network error,
   * a 5xx or a 429 (its Retry-After honoured), with a fresh instance token each try. Cloud's
   * `POST /v1/backup/runs` is an upsert on the run id where the latest report wins, so a retry is safe.
   */
  private async sendRunReport(
    report: BackupRunReport,
  ): Promise<{ outcome: RunReportOutcome; report: BackupRunReport }> {
    for (let attempt = 1; ; attempt++) {
      try {
        const api = await this.managedApi();
        try {
          await this.cloudBackup.reportRun(api, report);
          return { outcome: 'reported', report };
        } catch (error) {
          const refused = error instanceof FrameleafCloudError && (error.status === 400 || error.status === 422);
          if (!report.manifestKey || !refused) {
            throw error;
          }
          const withoutKey = { ...report, manifestKey: null };
          await this.cloudBackup.reportRun(api, withoutKey);
          return { outcome: 'reported-without-key', report: withoutKey };
        }
      } catch (error) {
        // a network failure (fetch's TypeError, or a socket error as its cause), a 5xx or a 429
        const retryable =
          error instanceof FrameleafCloudError
            ? error.status === null || error.status >= 500 || error.status === 429
            : error instanceof TypeError ||
              typeof (error as { cause?: { code?: unknown } } | null)?.cause?.code === 'string';
        if (!retryable || attempt >= RUN_REPORT_ATTEMPTS) {
          this.logger.warn(`Could not report the cloud backup run to Frameleaf Cloud: ${errorMessage(error)}`);
          return { outcome: 'not-reported', report };
        }
        const retryAfterMs =
          error instanceof FrameleafCloudError && error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : 0;
        await this.reportRetryDelay(
          Math.min(RUN_REPORT_MAX_WAIT_MS, Math.max(retryAfterMs, RUN_REPORT_BACKOFF_MS * 3 ** (attempt - 1))),
        );
      }
    }
  }

  /** FL-1769: the wait between run report attempts; a spec makes it instant. */
  protected reportRetryDelay(ms: number) {
    return sleep(ms);
  }

  private async keepUnreportedRun(report: BackupRunReport) {
    await this.updateMetadata((current) => ({
      ...current,
      unreportedRuns: [...(current.unreportedRuns ?? []).filter(({ runId }) => runId !== report.runId), report].slice(
        -MAX_UNREPORTED_RUNS,
      ),
    }));
  }

  private async dropUnreportedRun(runId: string) {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata?.unreportedRuns?.some((run) => run.runId === runId)) {
      return;
    }
    await this.updateMetadata(({ unreportedRuns, ...current }) => {
      const left = (unreportedRuns ?? []).filter((run) => run.runId !== runId);
      return left.length > 0 ? { ...current, unreportedRuns: left } : current;
    });
  }

  /**
   * FL-1769: the hourly check sends run reports Cloud has not accepted yet, oldest first. A report that
   * still fails stays for the next hour. A newer report of the same run replaced it when it was kept.
   */
  private async resendUnreportedRuns() {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    for (const report of metadata?.unreportedRuns ?? []) {
      const sent = await this.sendRunReport(report);
      if (sent.outcome === 'not-reported') {
        return;
      }
      await this.dropUnreportedRun(report.runId);
    }
  }

  /**
   * FL-362: a run's coverage, written once from its inventory and published to Frameleaf Cloud (managed
   * storage only; your own bucket keeps it here). Inclusion is claimed only against a committed manifest
   * Frameleaf Cloud can bind: the signed snapshot receipt of a client-encrypted run, or the reported key of
   * a legacy one. Never fails or holds up the backup.
   */
  private async publishCoverage(
    operation: MediaOperation,
    result: CloudBackupRunResult,
    committed: boolean,
    reported: { outcome: RunReportOutcome; report: BackupRunReport | null },
  ) {
    try {
      const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
      if (!metadata) {
        return;
      }
      const managed = metadata.target === 'managed';
      let snapshot: BackupCoverageSnapshot = null;
      // FL-1676: every backup is a signed snapshot, so coverage names its receipt
      if (committed && result.manifestKey && BACKUP_SNAPSHOT_KEY.test(result.manifestKey)) {
        snapshot = await this.receiptReference(metadata, result.manifestId);
      }
      const written = await this.coverage.write({
        runId: operation.id,
        managed,
        instanceId: managed ? await this.linkedInstanceId() : null,
        snapshot,
        runReport: managed ? reported.report : null,
      });
      if (written && managed) {
        await this.coverage.publish(operation.id);
        await this.coverage.publishDue();
      }
    } catch (error) {
      this.logger.warn(`Could not record the cloud backup coverage of run ${operation.id}: ${errorMessage(error)}`);
    }
  }

  /** FL-362: the accepted signed receipt of a client-encrypted run's manifest, as coverage names it. */
  private async receiptReference(
    metadata: FrameleafCloudBackup,
    manifestId: string | null,
  ): Promise<BackupCoverageSnapshot> {
    const history = mergeBackupHistory(
      await readBackupHistory(this.clientHistoryPath(metadata.bucketRef)),
      this.importedHistory.get(metadata.keyFingerprint),
    );
    const record = history?.snapshots.find(({ descriptor }) => descriptor.snapshotId === manifestId);
    return record
      ? {
          kind: 'receipt',
          vaultId: record.descriptor.vaultId,
          snapshotId: record.descriptor.snapshotId,
          digest: record.digest,
        }
      : null;
  }

  /** FL-362: the Frameleaf Cloud instance this server is linked as, or null. */
  private async linkedInstanceId(): Promise<string | null> {
    const { linked, link } = await readCloudLink(this.gatewayDeps());
    return linked && link?.instanceId ? link.instanceId : null;
  }

  /**
   * FL-362: the run's inventory, before its database copy, so that copy carries it: every account, each
   * owned original's decision under the account's choice and the licence of the grant rotated for this
   * run. A run that already holds one keeps it; one whose database copy was taken before FL-362 has none,
   * and walks everything the licence covers, as before.
   */
  private async decide(run: Run, licence: BackupLicenceScope) {
    if (
      !(await this.selection.getDecisionRun(run.id)) &&
      run.progress.result.phase === 'database' &&
      !run.progress.result.database
    ) {
      const identity = await loadInstanceIdentity(this.gatewayDeps());
      await this.selection.captureInventory({
        runId: run.id,
        manifestKey: run.progress.result.manifestKey!,
        instanceId: identity.instanceId,
        licence,
      });
    }
    if (await this.selection.getDecisionRun(run.id)) {
      run.decided = true;
      run.eligibleOwners = await this.selection.getEligibleOwners(run.id);
    } else {
      run.decided = false;
      run.eligibleOwners = await this.eligibleOwners(licence);
    }
  }

  /**
   * The run's manifest row, created on its first claim with the name its backup will have: the next number
   * in the signed history and the run's own id. A later claim carries on with the same one.
   */
  private async openManifest(run: Run) {
    const { result } = run.progress;
    if (result.manifestId && (await this.index.getManifest(result.manifestId))) {
      return;
    }
    const history = mergeBackupHistory(
      await readBackupHistory(this.clientHistoryPath(run.metadata.bucketRef)),
      this.importedHistory.get(run.metadata.keyFingerprint),
    );
    const sequence = (history ? selectBackupSnapshot(history).record.descriptor.sequence : 0) + 1;
    const manifest = await this.index.createManifest({
      bucket: run.metadata.bucketRef,
      key: snapshotObjectKey(
        run.metadata.instanceId,
        `s/${String(sequence).padStart(12, '0')}-${run.id.replaceAll('-', '')}`,
      ),
      operationId: run.id,
    });
    run.progress.result = { ...result, manifestId: manifest.id, manifestKey: manifest.key };
  }

  /**
   * A fresh run removes abandoned temporary dumps. A resumed database phase keeps its checkpointed source.
   */
  private async removeLeftoverDumps(keep: string | null = null) {
    const folder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const names = await this.storageRepository.readdir(folder).catch((): string[] => []);
    for (const name of names) {
      if (isCloudBackupDumpName(name) && join(folder, name) !== keep) {
        await this.storageRepository.unlink(join(folder, name));
      }
    }
  }

  /**
   * FL-1676: the backup itself. A new database dump, then everything the run decided on, through the backup
   * engine, which stores what storage does not hold yet and the catalog last. Progress is written every few
   * seconds; a pause or a cancel asked for meanwhile stops the engine, and the checkpoint settles it.
   * Answers whether to carry on (no on a stop or a lost claim).
   */
  private async backUpToVault(
    run: Run,
    repository: Repository,
    settings: SystemConfig['frameleafCloud']['cloudBackup'],
  ): Promise<boolean> {
    const named = parseSnapshotObjectKey(run.progress.result.manifestKey!)!;
    if ((await repository.listSnapshots()).some(({ key }) => key === named.key)) {
      // Stored by a claim that stopped before it could save what storage answered: the version a signed record
      // needs is not known here, so this backup cannot be vouched for. It stays restorable; the next run is new.
      throw new Error('This backup was stored but not recorded before it stopped. Back up again.');
    }
    // FL-1677: outside the upload hours a run waits, paused, for the hourly check to carry it on
    const { server } = await this.readSettings();
    const window = uploadWindow(settings.uploadHours, serverTimeZone(server));
    if (!window.open) {
      await this.pauseForUploadHours(run);
    }
    run.progress.result = { ...run.progress.result, phase: 'assets' };
    if (!(await this.checkpoint(run))) {
      return false;
    }

    await this.removeLeftoverDumps();
    const dump = await this.databaseBackup.createDatabaseBackup(CLOUD_BACKUP_DUMP_PREFIX, {
      signal: executionSignal(),
      progress: advanceExecutionProgress,
    });
    const controller = new AbortController();
    const stopRequested = new Error('stop requested');
    const relay = (signal?: AbortSignal) => {
      if (!signal) return;
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    };
    relay(executionSignal());
    relay(this.lease?.lost.signal);
    let writtenAt = Date.now();
    let writing: Promise<unknown> = Promise.resolve();
    // the upload hours end: the run pauses at its next progress write
    const closing =
      window.open && window.closesAt
        ? setTimeout(
            () => handlePromiseError(this.pauseForUploadHours(run), this.logger),
            window.closesAt.getTime() - Date.now(),
          )
        : undefined;
    try {
      const outcome = await this.runner.run({
        repository,
        runId: run.id,
        instanceId: run.metadata.instanceId,
        createdAt: asIso(run.operation.createdAt) ?? new Date().toISOString(),
        sequence: named.sequence,
        snapshotId: run.id.replaceAll('-', ''),
        mediaLocation: StorageCore.getMediaLocation(),
        scratch: join(identityDirectory(this.configRepository), 'cloud-backup-scratch'),
        dump,
        include: { thumbs: settings.include.thumbs, encodedVideo: settings.include.encodedVideo },
        compactPhotos: settings.compactPhotos || cloudBackupJxlEnabled(),
        ...(run.decided && { decisionRunId: run.id }),
        mayUpload: (ownerId) => this.mayUpload(run, ownerId),
        signal: controller.signal,
        fail: (error) => controller.abort(error),
        onProgress: ({ files, filesTotal, storedBytes }) => {
          reportExecutionProgress('files', files);
          if (Date.now() - writtenAt < CLOUD_BACKUP_TICK_MS) return;
          writtenAt = Date.now();
          run.progress.result = {
            ...run.progress.result,
            assets: files,
            total: filesTotal,
            bytesUploaded: storedBytes,
          };
          writing = this.operations
            .setBulkResult(run.id, run.claimToken, {
              result: run.progress.result,
              processedUnits: files,
              totalUnits: filesTotal,
              progress: runProgress(run.progress.result),
              leaseMs: CLOUD_BACKUP_LEASE_MS,
            })
            .then((written) => {
              if (!written) controller.abort(new OperationClaimLostError());
              else if (
                written.status === MediaOperationStatus.Cancelling ||
                written.cancelRequestedAt ||
                written.pauseRequestedAt
              )
                controller.abort(stopRequested);
            })
            // the lease decides whether the run goes on, not one count that could not be written
            .catch((error: unknown) =>
              this.logger.warn(`Cloud backup run ${run.id}: could not write its progress: ${errorMessage(error)}`),
            );
        },
      });
      run.summary = outcome.summary;
      run.progress.result = {
        ...run.progress.result,
        phase: 'manifest',
        stored: { versionId: outcome.stored.versionId, ciphertextSha256: outcome.stored.ciphertextSha256 },
        uploaded: outcome.uploaded,
        skipped: outcome.skipped,
        kept: outcome.kept,
        missing: outcome.missing,
        changed: outcome.changed,
        unprotected: outcome.unprotected,
        bytesUploaded: outcome.stored.snapshot.stats.storedBytes,
        bytesSaved: outcome.summary.bytesSaved,
        assets: outcome.summary.assets,
        total: outcome.summary.assets,
        database: outcome.summary.database,
        lockedKeyOwners: outcome.lockedKeyOwners,
        lockedKeyIds: outcome.lockedKeyIds,
        sealedKeyIds: outcome.sealedKeyIds,
      };
      // Saved whatever a pause or a cancel asks: the backup is stored, and recording it comes next.
      const saved = await this.operations.setBulkResult(run.id, run.claimToken, {
        result: run.progress.result,
        processedUnits: run.progress.result.assets,
        totalUnits: run.progress.result.total ?? run.progress.result.assets,
        progress: runProgress(run.progress.result),
        leaseMs: CLOUD_BACKUP_LEASE_MS,
      });
      if (!saved) {
        this.logger.warn(`Cloud backup run ${run.id}: claim lost after its backup was stored`);
        return false;
      }
      return true;
    } catch (error) {
      await writing;
      if (controller.signal.reason === stopRequested) {
        // the checkpoint settles the pause or the cancel, and says not to carry on
        return this.checkpoint(run);
      }
      throw error;
    } finally {
      clearTimeout(closing);
      await this.storageRepository.unlink(dump).catch(() => {});
    }
  }

  /**
   * FL-1677: a backup run paused for the upload hours, marked so that the hourly check carries it on once
   * they open again. A run paused by hand is never carried on by itself.
   */
  private async pauseForUploadHours(run: Run) {
    await this.updateMetadata((current) => ({ ...current, uploadHoursPausedRunId: run.id }));
    await this.operations.requestPause(run.id, run.operation.ownerId, BUCKET_KINDS);
  }

  private async resumeAfterUploadHours(
    metadata: FrameleafCloudBackup,
    hours: SystemConfig['frameleafCloud']['cloudBackup']['uploadHours'],
    timeZone: string,
  ) {
    const id = metadata.uploadHoursPausedRunId;
    if (!id || !uploadWindow(hours, timeZone).open) {
      return;
    }
    await this.updateMetadata(({ uploadHoursPausedRunId: _id, ...current }) => current);
    const operation = await this.operations.getOfKind(id, KIND);
    if (operation?.status === MediaOperationStatus.Paused) {
      await this.operations.resume(id, operation.ownerId);
    }
  }

  /**
   * The stored backup added to the signed history (and Frameleaf Cloud's copy of it), then this server's
   * own record of what it holds. Each step is safe to do twice.
   */
  private async recordStoredBackup(run: Run, repository: Repository): Promise<boolean> {
    const { result } = run.progress;
    if (!result.stored) {
      throw new Error('This backup was stored without a receipt. Back up again.');
    }
    const summary =
      run.summary ??
      summarizeCatalog(
        await readVaultCatalog(
          repository,
          await repository.readSnapshot(parseSnapshotObjectKey(result.manifestKey!)!.key),
        ),
      );
    await this.recordClientSnapshot(run, result.stored, vaultKeyVersion(repository));
    await this.index.finishManifest(result.manifestId!, {
      status: 'complete',
      assetCount: summary.assets,
      fileCount: summary.files,
      bytes: summary.bytes,
      databaseKey: summary.database?.key ?? null,
      originals: summary.originals,
    });
    run.progress.result = { ...run.progress.result, phase: 'done', bytesSaved: summary.bytesSaved };
    // Written whatever a pause or cancel asks: the backup is complete, and `finish` settles either.
    const written = await this.operations.setBulkResult(run.id, run.claimToken, {
      result: run.progress.result,
      processedUnits: run.progress.result.assets,
      totalUnits: run.progress.result.total ?? run.progress.result.assets,
      progress: runProgress(run.progress.result),
      leaseMs: CLOUD_BACKUP_LEASE_MS,
    });
    if (!written) {
      this.logger.warn(`Cloud backup run ${run.id}: claim lost after its backup was recorded`);
      return false;
    }
    return true;
  }

  /**
   * FL-362: the accounts a run may upload for, from the licence coverage of the grant rotated for it. A
   * Server licence (or your own bucket) covers everyone; Individual licences cover the accounts they are
   * bound to (`fingerprint.user`); none covers nobody. Null: every account.
   */
  private async eligibleOwners(licence: BackupLicenceScope): Promise<Set<string> | null> {
    if (licence.scope === 'all' || licence.scope === 'own-bucket') {
      return null;
    }
    if (licence.scope === 'none') {
      return new Set();
    }
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    const users = await this.userRepository.getList({ withDeleted: true });
    return new Set(
      users
        .map(({ id }) => id)
        .filter((id) => isLicenceEligible(licence, backupUserFingerprint(identity.instanceId, id))),
    );
  }

  /** FL-362: whether this run uploads an account's files. */
  private mayUpload(run: Run, ownerId: string | null) {
    return !run.eligibleOwners || (!!ownerId && run.eligibleOwners.has(ownerId));
  }

  private async finish(run: Run) {
    assertExecutionActive();
    const { id, claimToken, operation } = run;
    const { result } = run.progress;
    // The manifest is in the bucket and the `done` checkpoint saved: its recorded files can go now, once
    // each account's committed originals are counted from them (FL-362).
    if (result.manifestId && (await this.selection.getDecisionRun(id))) {
      await this.selection.recordIncluded(id, result.manifestId);
    }
    // The manifest is in the bucket: the backup is complete, even when a cancel arrived after it.
    const finishedAt = new Date().toISOString();
    const firstBackup = !run.metadata.lastSuccessAt;
    await this.recordRun(operation, result, 'completed');
    this.settleNotices('cloud-backup:failed', 'cloud-backup:key-locked');
    // FL-1769: recorded complete here, so Cloud must never hear "failed" for this run: a step below that
    // throws is logged, and the run is reported as succeeded before the operation is closed
    run.progress.completed = true;
    await this.updateMetadata((current) => ({
      ...current,
      lastSuccessAt: finishedAt,
      lastManifestKey: result.manifestKey ?? current.lastManifestKey,
      ...(result.bytesSaved !== undefined && { bytesSaved: result.bytesSaved }),
    }));
    const reported = await this.reportManagedRun(operation, result, 'succeeded');
    const completed =
      (await this.operations.beginValidation(id, claimToken, true)) &&
      (await this.operations.complete(id, claimToken, { resultAssetId: null }, undefined, true));
    if (!completed) {
      // Cancelled after the manifest was written: the backup stands as recorded; settle the cancel.
      await this.operations.acknowledgeCancel(id, claimToken, { released: false });
    }
    this.logger.log(
      `Cloud backup run ${id} finished: ${result.uploaded} uploaded, ${result.skipped} already backed up, ${result.kept} unreadable and kept from the backup before, ${result.missing} missing`,
    );
    if (firstBackup) {
      await this.announceActivation({ completed: true });
    }
    await this.publishCoverage(operation, result, true, reported);
    // FL-164: a scheduled run is followed by the clean-up of runs past retention, once it has finished.
    // FL-1769: not after a run that left files out (a drive gone, or one that cannot be read, say): an older backup
    // may be the last one that holds them, so retention waits for a run that saves or keeps each of them. A preview
    // or another file this server makes again holds nothing up.
    if (result.unprotected > 0 && (operation.snapshot as { scheduled?: boolean }).scheduled) {
      this.logger.warn(
        `Cloud backup run ${id} left ${result.unprotected} missing or unreadable files out; the clean-up after it is skipped`,
      );
    } else if ((operation.snapshot as { scheduled?: boolean }).scheduled) {
      await this.createOperation(operation.ownerId, run.metadata, 'prune', { scheduled: true, dryRun: false });
    }
  }

  /** Write the cursor and counts; answer whether to carry on (no on a lost claim, a cancel or a pause). */
  private async checkpoint(run: Run): Promise<boolean> {
    assertExecutionActive();
    const { id, claimToken, operation } = run;
    const { result } = run.progress;
    reportExecutionProgress('assets', result.assets);
    const written = await this.operations.setBulkResult(id, claimToken, {
      result: this.transferResult(operation, result),
      processedUnits: result.assets,
      totalUnits: result.total ?? result.assets,
      progress: runProgress(result),
      leaseMs: CLOUD_BACKUP_LEASE_MS,
    });
    return this.proceed(id, claimToken, written, operation, result);
  }

  private async proceed(
    id: string,
    claimToken: string,
    written: MediaOperationWriteState | undefined,
    operation: MediaOperation,
    result: CloudBackupRunResult,
  ): Promise<boolean> {
    if (!written) {
      this.logger.warn(`Cloud backup run ${id}: claim lost, stopping`);
      return false;
    }
    if (written.status === MediaOperationStatus.Cancelling || written.cancelRequestedAt) {
      if (await this.operations.acknowledgeCancel(id, claimToken, { released: false })) {
        await this.endManifest(result, 'cancelled');
        await this.recordRun(operation, result, 'cancelled');
        await this.publishCoverage(
          operation,
          result,
          false,
          await this.reportManagedRun(operation, result, 'cancelled'),
        );
        this.logger.log(`Cloud backup run ${id} cancelled`);
      }
      return false;
    }
    if (written.pauseRequestedAt) {
      if (await this.operations.settlePause(id, claimToken)) {
        this.logger.log(`Cloud backup run ${id} paused`);
        return false;
      }
      // A withdrawn pause can continue; cancellation or claim loss cannot.
      if (!(await this.operations.heartbeat(id, claimToken, CLOUD_BACKUP_LEASE_MS, { requireActiveClaim: true }))) {
        if (await this.operations.acknowledgeCancel(id, claimToken, { released: false })) {
          await this.endManifest(result, 'cancelled');
          await this.recordRun(operation, result, 'cancelled');
          await this.publishCoverage(
            operation,
            result,
            false,
            await this.reportManagedRun(operation, result, 'cancelled'),
          );
        }
        return false;
      }
    }
    return true;
  }

  /** A run that ends without a manifest keeps nothing of it; what it uploaded stays in the index. */
  private async endManifest(result: CloudBackupRunResult, status: 'cancelled' | 'failed') {
    if (!result.manifestId) {
      return;
    }
    // A manifest already in the bucket stays complete, whatever happens to its run afterwards.
    const row = await this.index.getManifest(result.manifestId);
    if (row?.status === 'complete') {
      return;
    }
    await this.index.finishManifest(result.manifestId, { status });
  }

  private async recordRun(
    operation: MediaOperation,
    result: CloudBackupRunResult,
    status: FrameleafCloudBackupRun['status'],
    error?: string,
  ) {
    const finished = (['completed', 'failed', 'cancelled'] as FrameleafCloudBackupRun['status'][]).includes(status);
    const before = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    // FL-228: a first backup that starts or fails moves the activation chain; a claim resumed is no news
    const changed = before?.lastRun?.operationId !== operation.id || before.lastRun.status !== status;
    const announce = changed && !before?.lastSuccessAt && (status === 'running' || status === 'failed');
    await this.updateMetadata((current) => ({
      ...current,
      lastRun: {
        operationId: operation.id,
        status,
        startedAt: asIso(operation.createdAt) ?? new Date().toISOString(),
        ...(finished && { finishedAt: new Date().toISOString() }),
        uploaded: result.uploaded,
        skipped: result.skipped,
        missing: result.missing,
        ...(result.kept > 0 && { kept: result.kept }),
        bytesUploaded: result.bytesUploaded,
        ...(result.manifestKey && { manifestKey: result.manifestKey }),
        ...(error && { error }),
      },
    }));
    if (announce) {
      await this.announceActivation();
    }
    if (changed && (status === 'completed' || status === 'failed')) {
      await this.queueBackupEvent(operation, result, status);
    }
  }

  /**
   * FL-819: workflows that start when a backup finishes or fails. Counts only: never a photo, an
   * account or the error text, which can name files. The delivery id is the run's, so a run recorded
   * twice is announced once. Never fails the backup.
   */
  private async queueBackupEvent(
    operation: MediaOperation,
    result: CloudBackupRunResult,
    status: 'completed' | 'failed',
  ) {
    try {
      await this.jobRepository.queue({
        name: JobName.WorkflowEventDispatch,
        data: {
          event: {
            trigger: status === 'completed' ? WorkflowTrigger.CloudBackupCompleted : WorkflowTrigger.CloudBackupFailed,
            ownerId: operation.ownerId,
            deliveryId: `cloud-backup:${operation.id}:${status}`,
            occurredAt: new Date().toISOString(),
            subject: { kind: 'cloud-backup', id: operation.id, name: 'Cloud Backup' },
            detail: {
              uploaded: result.uploaded,
              alreadyBackedUp: result.skipped,
              missing: result.missing + result.kept,
              bytesUploaded: result.bytesUploaded,
              startedAt: asIso(operation.createdAt) ?? null,
            },
          },
        },
      });
    } catch (error) {
      this.logger.warn(`Could not start the workflows for cloud backup run ${operation.id}: ${errorMessage(error)}`);
    }
  }

  /* ------------------------------------------------------------------ */
  /* FL-164: verification, clean-up and restore                          */
  /* ------------------------------------------------------------------ */

  /**
   * A checkpoint for a verification, a clean-up or a restore: the result and counts written, then whether
   * to carry on. A cancel is settled here; a pause hands the operation back, to carry on from its cursor.
   */
  private async checkpointTask(
    operation: MediaOperation,
    claimToken: string,
    result: object,
    units: { processed: number; total: number; progress: number },
  ): Promise<TaskCheckpoint> {
    assertExecutionActive();
    const written = await this.operations.setBulkResult(operation.id, claimToken, {
      result: this.transferResult(operation, result),
      processedUnits: units.processed,
      totalUnits: units.total,
      progress: Math.min(100, Math.max(0, Math.floor(units.progress))),
      leaseMs: CLOUD_BACKUP_LEASE_MS,
    });
    if (!written) {
      this.logger.warn(`Cloud backup operation ${operation.id}: claim lost, stopping`);
      return 'stopped';
    }
    reportExecutionProgress(`task:${taskOf(operation)}`, units.processed);
    if (written.status === MediaOperationStatus.Cancelling || written.cancelRequestedAt) {
      if (!(await this.operations.acknowledgeCancel(operation.id, claimToken, { released: false }))) return 'stopped';
      this.logger.log(`Cloud backup operation ${operation.id} cancelled`);
      return 'cancelled';
    }
    if (written.pauseRequestedAt) {
      if (await this.operations.settlePause(operation.id, claimToken)) {
        this.logger.log(`Cloud backup operation ${operation.id} paused`);
        return 'stopped';
      }
      // A withdrawn pause can continue; cancellation or claim loss cannot.
      if (
        !(await this.operations.heartbeat(operation.id, claimToken, CLOUD_BACKUP_LEASE_MS, {
          requireActiveClaim: true,
        }))
      ) {
        return (await this.operations.acknowledgeCancel(operation.id, claimToken, { released: false }))
          ? 'cancelled'
          : 'stopped';
      }
    }
    return 'continue';
  }

  /** Mark a verification, a clean-up or a restore running; answers false when it was cancelled meanwhile. */
  private async startTask(operation: MediaOperation, claimToken: string): Promise<boolean> {
    const running = await this.operations.reportProgress(operation.id, claimToken, {
      status: MediaOperationStatus.Rendering,
      processedUnits: Number(operation.processedUnits ?? 0),
      totalUnits: operation.totalUnits === null ? null : Number(operation.totalUnits),
      progress: Number(operation.progress ?? 0),
    });
    if (!running) {
      await this.operations.acknowledgeCancel(operation.id, claimToken, { released: false });
    }
    return !!running;
  }

  /** Complete an operation whose work is done; a cancel that arrived at the very end is settled instead. */
  private async completeTask(operation: MediaOperation, claimToken: string): Promise<boolean> {
    const completed =
      (await this.operations.beginValidation(operation.id, claimToken, true)) &&
      (await this.operations.complete(operation.id, claimToken, { resultAssetId: null }, undefined, true));
    if (!completed) {
      await this.operations.acknowledgeCancel(operation.id, claimToken, { released: false });
    }
    return completed;
  }

  /** A verification, a clean-up or a restore failed: after its automatic retry, the administrators hear why. */
  private async failTask(
    operation: MediaOperation,
    claimToken: string,
    error: unknown,
    what: keyof typeof FAILED_TASK_TEMPLATE,
  ) {
    if (await this.settleBackupStop(operation, claimToken, error)) return false;
    if (await this.waitForManagedRenewal(operation, claimToken, error)) return false;
    // a file system error names its path: shown to administrators, it names it below the media folder only
    const diagnostic = maskMediaPath(errorMessage(error));
    this.logger.error(`${what} ${operation.id} failed: ${diagnostic}`);
    // FL-2029: a restore with no room says so, to an owner too (its message names sizes only)
    const message =
      operation.kind === RESTORE_KIND &&
      (operation.snapshot as CloudBackupRestoreSnapshot).owner &&
      !(error instanceof RestoreSpaceError)
        ? 'The owner backup restore stopped. Already restored work is retained; check access and backup availability.'
        : diagnostic;
    const failure = {
      error: message,
      errorCode: operation.kind === RESTORE_KIND ? 'cloud_restore_failed' : `cloud_backup_${taskOf(operation)}_failed`,
    };
    const outcome =
      // retrying in 30 seconds frees no space
      error instanceof ManagedBackupAuthorizationError || error instanceof RestoreSpaceError
        ? await this.operations.fail(operation.id, claimToken, failure, { retry: false, requireActiveClaim: true })
        : await this.operations.fail(operation.id, claimToken, failure);
    if (outcome === 'failed') {
      this.notify({
        level: NotificationLevel.Error,
        title: `${what} failed`,
        description: message,
        systemTemplate: { version: 1, key: FAILED_TASK_TEMPLATE[what], args: { error: message } },
        dedupeKey:
          operation.kind === RESTORE_KIND ? restoreNoticeKey(operation) : `cloud-backup:${taskOf(operation)}-failed`,
        dedupeDays: 1,
        // named so a device can open it; a verification, clean-up or restore is started again from settings
        job: { id: operation.id, type: 'cloud-backup-run', actions: [] },
      });
    }
    return outcome === 'failed';
  }

  private async waitForManagedRenewal(operation: MediaOperation, claimToken: string, error: unknown): Promise<boolean> {
    if (!(error instanceof ManagedBackupAuthorizationError) || error.retryAfterMs === null) return false;
    if (
      !(await this.operations.requeue(operation.id, claimToken, {
        delayMs: error.retryAfterMs,
        returnAttempt: true,
        requireActiveClaim: true,
      }))
    )
      await this.settleBackupStop(operation, claimToken, new OperationClaimLostError());
    return true;
  }

  private async settleBackupStop(operation: MediaOperation, claimToken: string, error: unknown): Promise<boolean> {
    if (await settleOperationStop(this.operations, operation, claimToken)) return true;
    if (!(error instanceof OperationClaimLostError)) return false;
    await handBackOperation(this.operations, operation, claimToken);
    return true;
  }

  private async runVerify(operation: MediaOperation, claimToken: string): Promise<void> {
    const snapshot = operation.snapshot as { depth?: 'sample' | 'full' };
    const depth = snapshot.depth === 'full' ? 'full' : 'sample';
    const stored = operation.result as Partial<CloudBackupVerifyResult> | null;
    const fresh = emptyVerifyResult(depth, new Date());
    const start: CloudBackupVerifyResult = stored?.task === 'verify' ? { ...fresh, ...stored } : fresh;
    try {
      const opened = await this.openBucket(operation, claimToken, () => Promise.resolve());
      if (!opened || !(await this.startTask(operation, claimToken))) {
        return;
      }
      // ponytail: the engine checks in one pass, so a pause or a cancel is honoured once it has finished
      const result = await this.maintenance.verify(opened, await this.openRepository(opened), start);
      const final = await this.checkpointTask(operation, claimToken, result, {
        processed: result.checked,
        total: result.total,
        progress: 100,
      });
      if (final !== 'continue') {
        return;
      }
      const at = new Date().toISOString();
      const degraded = result.missing + result.mismatched + result.degradedManifests > 0;
      await this.updateMetadata((current) => ({
        ...current,
        lastVerify: {
          operationId: operation.id,
          depth,
          at,
          status: degraded ? 'degraded' : 'passed',
          checked: result.checked,
          missing: result.missing,
          mismatched: result.mismatched,
          degradedManifests: result.degradedManifests,
        },
        ...(depth === 'full' && { lastFullVerifyAt: at }),
      }));
      await this.completeTask(operation, claimToken);
      this.logger.log(
        `Cloud backup check ${operation.id} (${depth}): ${result.checked} checked, ${result.missing} missing, ${result.mismatched} damaged`,
      );
      if (degraded) {
        this.notify({
          level: NotificationLevel.Warning,
          title: 'Cloud backup check found problems',
          description: [
            `${result.missing} backed-up files are missing and ${result.mismatched} are damaged.`,
            'The next backup uploads them again from this server;',
            `${result.degradedManifests} earlier backups are marked incomplete.`,
          ].join(' '),
          systemTemplate: {
            version: 1,
            key: 'cloud-backup-check-problems',
            args: { missing: result.missing, damaged: result.mismatched, incomplete: result.degradedManifests },
          },
          dedupeKey: `cloud-backup:verify:${operation.id}`,
          dedupeDays: 7,
        });
      } else {
        this.settleNotices('cloud-backup:verify');
      }
    } catch (error) {
      if (await this.failTask(operation, claimToken, error, 'Cloud backup check')) {
        await this.updateMetadata((current) => ({
          ...current,
          lastVerify: {
            operationId: operation.id,
            depth,
            at: new Date().toISOString(),
            status: 'failed',
            checked: start.checked,
            missing: start.missing,
            mismatched: start.mismatched,
            degradedManifests: start.degradedManifests,
            error: errorMessage(error),
          },
        }));
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* FL-879: the restore drill                                            */
  /* ------------------------------------------------------------------ */

  /**
   * FL-879: after a scheduled backup run finished, the monthly restore drill starts when one is due:
   * none finished in the last 30 days, and none failed in the last day. It runs straight after the
   * backup, inside the backup schedule (FL-362), and holds the bucket like any other operation.
   */
  private async startDueDrill(backup: MediaOperation) {
    if (!(backup.snapshot as { scheduled?: boolean } | null)?.scheduled) return;
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata || metadata.lastRun?.operationId !== backup.id || metadata.lastRun.status !== 'completed') return;
    if (!this.drillDue(await this.drills.latestFinished(), new Date())) return;
    const created = await this.createOperation(backup.ownerId, metadata, 'drill', { scheduled: true });
    if (!created.created && created.activeTask !== 'drill') {
      // another operation took the bucket first: the drill waits for it, as a scheduled run does
      await this.updateMetadata((current) => ({ ...current, drillDueAt: new Date().toISOString() }));
    }
  }

  /** FL-879: a drill that found the bucket busy starts once the operation holding it has ended. */
  private async startHeldDrill() {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata?.drillDueAt) return;
    const { frameleafCloud } = await this.readSettings();
    const owner = await this.userRepository.getAdmin();
    if (!owner || !frameleafCloud.cloudBackup.enabled || frameleafCloud.cloudBackup.target === 'off') {
      await this.updateMetadata(({ drillDueAt: _due, ...current }) => current);
      return;
    }
    const created = await this.createOperation(owner.id, metadata, 'drill', { scheduled: true });
    if (created.created || created.activeTask === 'drill') {
      await this.updateMetadata(({ drillDueAt: _due, ...current }) => current);
    }
  }

  private drillDue(latest: BackupRestoreReport | null | undefined, now: Date) {
    if (!latest) return true;
    const at = new Date(latest.startedAt as unknown as string).getTime();
    if (latest.result === 'failed') return now.getTime() - at >= DRILL_FAILED_BACKOFF_MS;
    return now.getTime() - at >= DRILL_INTERVAL_DAYS * 24 * 60 * 60_000;
  }

  /** FL-879: the newest drill and the next one, for the status (the attention fields administrators see). */
  private async drillStatus(configured: boolean) {
    const latest = configured ? await this.drills.latestFinished().catch(() => null) : null;
    const due = this.drillDue(latest, new Date());
    const nextDrillAt =
      !configured || due
        ? null
        : new Date(
            new Date(latest!.startedAt as unknown as string).getTime() +
              (latest!.result === 'failed' ? DRILL_FAILED_BACKOFF_MS : DRILL_INTERVAL_DAYS * 24 * 60 * 60_000),
          ).toISOString();
    return {
      lastDrill: latest ? mapDrill(latest) : null,
      drillDue: configured && due,
      nextDrillAt,
      drillNeedsAttention: latest?.result === 'failed',
    };
  }

  private async runDrill(operation: MediaOperation, claimToken: string): Promise<void> {
    const scheduled = !!(operation.snapshot as { scheduled?: boolean } | null)?.scheduled;
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    const target = metadata?.target ?? 'byo-s3';
    const startedAt = new Date();
    await this.drills.start({
      id: operation.id,
      target,
      trigger: scheduled ? 'scheduled' : 'manual',
      startedAt: startedAt.toISOString(),
    });
    const scratch = join(StorageCore.getBaseFolder(StorageFolder.Backups), `.restore-drill-${operation.id}`);
    let stop: TaskCheckpoint = 'continue';
    let outcome: DrillOutcome | null;
    try {
      const opened = await this.openBucket(operation, claimToken, () => Promise.resolve());
      if (!opened) return;
      if (!(await this.startTask(operation, claimToken))) {
        await this.drills.remove(operation.id);
        return;
      }
      const eligible = (ownerId: string | null) =>
        !!ownerId && isLicenceEligible(opened.licence, backupUserFingerprint(opened.metadata.instanceId, ownerId));
      outcome = await runRestoreDrill(opened, scratch, {
        open: () => this.openRepository(opened),
        eligible,
        makeDirectory: async (path) => {
          await mkdir(path, { recursive: true, mode: 0o700 });
        },
        removeDirectory: (path) => rm(path, { recursive: true, force: true }),
        rehearse: (dumpPath, assetIds) =>
          this.databaseBackup.rehearseRestore(dumpPath, {
            name: `frameleaf_drill_${operation.id.replaceAll('-', '')}`,
            assetIds,
          }),
        addedAt: (ids) => this.drills.assetsAddedAt(ids),
        progress: async (progress, checked) => {
          stop = await this.checkpointTask(
            operation,
            claimToken,
            { task: 'drill', checked },
            { processed: checked, total: 0, progress },
          );
          return stop === 'continue';
        },
      });
      if (!outcome) {
        if ((stop as TaskCheckpoint) === 'cancelled') await this.drills.remove(operation.id);
        return;
      }
    } catch (error) {
      outcome = drillOutcomeOf(error);
      if (!outcome) {
        if (await this.settleBackupStop(operation, claimToken, error)) {
          await this.drills.remove(operation.id);
          return;
        }
        if (await this.waitForManagedRenewal(operation, claimToken, error)) return;
        // the bucket could not be opened: the drill failed at its first step (or at the key, when it is missing)
        const step: DrillStep = /\bkey\b/i.test(errorMessage(error)) ? 'unlock' : 'fetch';
        this.logger.warn(
          `Restore drill ${operation.id} could not open the backup: ${maskMediaPath(errorMessage(error))}`,
        );
        outcome = {
          result: 'failed',
          failedStep: step,
          manifestKey: null,
          backupFrom: null,
          library: { items: 0, photos: 0, videos: 0, albums: 0 },
          restored: null,
          sampleSize: 0,
          checked: 0,
          matched: 0,
          mismatches: [],
        };
        if (!(await this.startTask(operation, claimToken))) {
          await this.drills.remove(operation.id);
          return;
        }
      } else {
        const cause = (error as Error).cause;
        this.logger.warn(
          `Restore drill ${operation.id} failed at ${outcome.failedStep}: ${(error as Error).message}${cause ? ` (${maskMediaPath(errorMessage(cause))})` : ''}`,
        );
      }
    }
    await this.recordDrill(operation, claimToken, outcome, { target, scheduled, startedAt });
  }

  /**
   * Keeps the drill's report. An unreadable identity key or a failed write must not leave the drill running and other
   * backup work blocked, nor hide it: a report not yet stored is kept as a failed, unsigned drill, so Backups shows
   * it. When even that can't be kept (FL-1378), the operation fails and administrators are told, so an earlier passed
   * drill never stands as the latest result unnoticed.
   */
  private async recordDrill(
    operation: MediaOperation,
    claimToken: string,
    outcome: DrillOutcome,
    context: { target: string; scheduled: boolean; startedAt: Date },
  ): Promise<void> {
    try {
      await this.finishDrill(operation, claimToken, outcome, context);
      return;
    } catch (error) {
      this.logger.warn(`Restore drill ${operation.id} could not be recorded: ${errorMessage(error)}`);
      // A report that can't be read is left alone: an unknown state never overwrites a signed report.
      const stored = await this.drills
        .get(operation.id)
        .then((row) => ({ row }))
        .catch((readError: unknown) => {
          this.logger.warn(`Restore drill ${operation.id} report could not be read: ${errorMessage(readError)}`);
          return null;
        });
      let recorded = !!stored?.row?.finishedAt;
      if (stored && !recorded) {
        // only while it is still unfinished: a signed report stored meanwhile is never overwritten
        recorded = await this.drills
          .finish(
            operation.id,
            {
              finishedAt: new Date().toISOString(),
              result: 'failed',
              failedStep: outcome.failedStep,
              signature: null,
              keyFingerprint: null,
              signerKey: null,
            },
            { onlyUnfinished: true },
          )
          .then(() => true)
          .catch((writeError: unknown) => {
            this.logger.error(`Restore drill ${operation.id} failure could not be stored: ${errorMessage(writeError)}`);
            return false;
          });
      }
      if (recorded) {
        await this.completeTask(operation, claimToken);
      } else {
        await this.failTask(operation, claimToken, error, 'Restore drill');
      }
    }
  }

  /** Sign and keep the report, record a pass as the restore test, tell administrators of a failure. */
  private async finishDrill(
    operation: MediaOperation,
    claimToken: string,
    outcome: DrillOutcome,
    { target, scheduled, startedAt }: { target: string; scheduled: boolean; startedAt: Date },
  ) {
    const finishedAt = new Date();
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    await loadInstanceIdentity(this.gatewayDeps());
    const report = drillReportOf(outcome, {
      id: operation.id,
      server: metadata?.instanceId ?? '',
      target,
      trigger: scheduled ? 'scheduled' : 'manual',
      startedAt,
      finishedAt,
    });
    const signed = signDrillReport(report, this.instanceIdentityRepository.currentSigner());
    await this.drills.finish(operation.id, {
      finishedAt: finishedAt.toISOString(),
      result: outcome.result,
      failedStep: outcome.failedStep,
      counts: {
        library: outcome.library,
        restored: outcome.restored,
        checked: outcome.checked,
        matched: outcome.matched,
      },
      sampleSize: outcome.sampleSize,
      mismatches: outcome.mismatches,
      report: report as unknown as Record<string, unknown>,
      signature: signed.signature.value,
      keyFingerprint: signed.signature.keyFingerprint,
      signerKey: signed.signature.publicKey,
    });
    if (outcome.result === 'passed') {
      await this.databaseBackup.recordDrillVerification(operation.id, operation.ownerId, finishedAt);
      this.settleNotices('cloud-backup:drill');
    } else {
      const words = DRILL_FAILURE_WORDS[outcome.failedStep ?? 'fetch'];
      this.notify({
        level: NotificationLevel.Error,
        title: 'Your backup didn’t restore',
        description: `${words} Your backups are still running; until this is fixed, Frameleaf can’t prove they would restore.`,
        systemTemplate: { version: 1, key: 'cloud-backup-drill-failed', args: { failure: words } },
        dedupeKey: `cloud-backup:drill:${operation.id}`,
        dedupeDays: 1,
      });
    }
    if (scheduled) {
      this.eventRepository
        .emit('RestoreDrillFinished', {
          reportId: operation.id,
          result: outcome.result,
          target,
          startedAt: report.startedAt,
          backupFrom: outcome.backupFrom,
          sample: outcome.sampleSize,
          matched: outcome.matched,
          durationSeconds: report.durationSeconds,
          failure: report.failure,
          failedStep: outcome.failedStep,
        })
        .catch((error: unknown) => this.logger.warn(`Could not send the restore drill email: ${errorMessage(error)}`));
    }
    await this.completeTask(operation, claimToken);
    this.logger.log(
      `Restore drill ${operation.id}: ${outcome.result}${outcome.failedStep ? ` at ${outcome.failedStep}` : ''}, ${outcome.matched} of ${outcome.sampleSize} matched`,
    );
  }

  private async runPrune(operation: MediaOperation, claimToken: string): Promise<void> {
    const snapshot = operation.snapshot as { dryRun?: boolean };
    const dryRun = snapshot.dryRun !== false;
    try {
      const opened = await this.openBucket(operation, claimToken, () => Promise.resolve());
      if (!opened) {
        return;
      }
      if (opened.readOnly && !dryRun) {
        throw new Error(
          `Frameleaf-managed storage is read-only for this server${readOnlyReason(opened.metadata)}, so nothing can be cleaned up.`,
        );
      }
      if (!(await this.startTask(operation, claimToken))) {
        return;
      }
      // ponytail: the engine's prune is one step, safe to stop anywhere; a pause or a cancel is honoured after it
      const repository = await this.openRepository(opened);
      await this.maintenance.adopt(opened, repository);
      const result = await this.maintenance.prune(opened, repository, opened.settings.retention, dryRun);
      // a dry run that was cancelled or paused at its end records nothing, so it never unlocks a clean-up
      const final = await this.checkpointTask(operation, claimToken, result, {
        processed: result.deleted,
        total: result.objectsRemoved,
        progress: 100,
      });
      if (final !== 'continue') {
        return;
      }
      await this.updateMetadata((current) => ({
        ...current,
        lastPrune: {
          operationId: operation.id,
          dryRun,
          at: new Date().toISOString(),
          manifestsKept: result.manifestsKept,
          manifestsRemoved: result.manifestsRemoved,
          objectsRemoved: result.objectsRemoved,
          bytesRemoved: result.bytesRemoved,
          dumpsRemoved: result.dumpsRemoved,
        },
      }));
      await this.completeTask(operation, claimToken);
      if (!dryRun) {
        this.settleNotices('cloud-backup:prune');
      }
    } catch (error) {
      await this.failTask(operation, claimToken, error, 'Cloud backup clean-up');
    }
  }

  private async runRestore(operation: MediaOperation, claimToken: string): Promise<void> {
    const snapshot = operation.snapshot as CloudBackupRestoreSnapshot;
    const stored = operation.result as Partial<CloudBackupRestoreResult> | null;
    let result: CloudBackupRestoreResult =
      stored?.task === 'restore' ? { ...emptyRestoreResult(), ...stored } : emptyRestoreResult();
    let stop: TaskCheckpoint = 'continue';
    try {
      const opened = await this.openBucket(operation, claimToken, () => Promise.resolve());
      if (!opened || !(await this.startTask(operation, claimToken))) {
        return;
      }
      const backup = await this.openSnapshot(opened, snapshot.manifestKey);
      const { manifest } = backup;
      if (snapshot.owner) {
        const { auth } = await this.index.getOwnerRestoreAuth(snapshot.owner);
        await this.checkOwnerRestoreItems(auth, manifest, snapshot, true);
      }
      const inPlace = IN_PLACE_SCOPES.has(snapshot.scope);
      const library = inPlace
        ? await this.libraryState(snapshot.assetIds ?? Object.keys(manifest.assets))
        : new Map<string, CloudBackupLibraryAsset>();
      const currentOriginals = new Map(
        [...library].filter(([, asset]) => !asset.isExternal).map(([id, asset]) => [id, asset.originalPath]),
      );
      // a missing item goes back beside a path another item took since (a storage template reuses freed paths)
      const missing = inPlace
        ? (snapshot.assetIds ?? Object.keys(manifest.assets)).filter((id) => manifest.assets[id] && !library.has(id))
        : [];
      const taken = new Set<string>();
      for (let at = 0; at < missing.length; at += LIBRARY_STATE_BATCH) {
        const batch = missing.slice(at, at + LIBRARY_STATE_BATCH);
        const batchPaths = batch.flatMap((id) => manifest.assets[id].files.map((file) => file.path));
        if (batchPaths.length === 0) {
          continue;
        }
        // Pass the full missing set so a selected asset in another batch never marks this batch's path as taken.
        for (const takenPath of await this.index.getTakenPaths(batchPaths, missing)) {
          taken.add(takenPath);
        }
      }
      const takenPaths = new Map(
        missing.map((id) => [
          id,
          new Set(manifest.assets[id].files.map((file) => file.path).filter((path) => taken.has(path))),
        ]),
      );
      const mediaLocation = StorageCore.getMediaLocation();
      const plan = restorePlan({
        manifest,
        scope: snapshot.scope,
        assetIds: snapshot.assetIds,
        operationId: operation.id,
        mediaLocation,
        currentOriginals,
        takenPaths,
        paths: snapshot.paths ?? null,
        folder: snapshot.folder ?? null,
      });
      if (snapshot.owner) {
        plan.files = plan.files.filter((file) => file.role === 'original' || file.role === 'sidecar');
        if (plan.files.some((file) => !file.inPlace)) throw new Error('Owner restore destination unavailable');
      }
      if ((snapshot.assetIds || snapshot.paths) && plan.files.length === 0 && snapshot.scope !== 'album') {
        throw new Error('This backup does not hold the chosen items.');
      }
      const done = await this.restorer.restore({
        read: backup.read,
        manifest,
        scope: snapshot.scope,
        files: plan.files,
        destination: plan.destination,
        mediaLocation,
        backupsFolder: StorageCore.getBaseFolder(StorageFolder.Backups),
        operationId: operation.id,
        start: result,
        checkpoint: async (current) => {
          result = current;
          stop = await this.checkpointTask(operation, claimToken, current, restoreUnits(current));
          return stop === 'continue';
        },
        ...(snapshot.owner && {
          publish: (
            file: CloudBackupRestoreFile,
            _staged: string,
            publish: () => Promise<'written' | 'skipped' | 'replaced'>,
          ) => this.withOwnerRestoreFile(operation, claimToken, manifest, snapshot, file, publish),
        }),
        library: (current) =>
          snapshot.owner
            ? this.restoreOwnerLibrary(operation, claimToken, manifest, snapshot, plan.files, current)
            : this.restoreLibrary(manifest, snapshot, plan.files, library, current),
        // FL-721: a key file that became live has a row to match, and no stale key loaded anywhere
        completedFile: (file, outcome) => this.onLockedKeyRestored(file, outcome, mediaLocation),
      });
      if (done && inPlace) {
        // FL-721: an encrypted item this server's key file for its owner does not open is said so, never left
        // silent; saved with the last checkpoint, so the owner's Activity entry carries it too
        done.encryptedWithOlderKey = await countEncryptedWithOlderKey(plan.files, mediaLocation);
        if (done.encryptedWithOlderKey > 0) {
          this.logger.warn(
            `Cloud backup restore ${operation.id}: ${done.encryptedWithOlderKey} restored items are encrypted with an older key that this server's Locked key file does not open`,
          );
        }
      }
      if (done) {
        result = done;
        stop = await this.checkpointTask(operation, claimToken, done, { ...restoreUnits(done), progress: 100 });
      }
      if (!done || stop !== 'continue') {
        if (stop === 'cancelled') {
          await this.recordRestore(operation, snapshot, result, 'cancelled');
        }
        return;
      }
      // what went back in place gets its thumbnails and previews again
      const regenerate = done.restoredAssetIds.filter((assetId) => library.has(assetId));
      if (regenerate.length > 0) {
        await this.jobRepository.queueAll(
          regenerate.map((assetId) => ({ name: JobName.AssetGenerateThumbnails, data: { id: assetId } })),
        );
      }
      if (snapshot.owner) {
        await this.ownerBackupClaim();
        for (const id of snapshot.assetIds ?? [])
          await this.index.withOwnerRestore(
            snapshot.owner,
            snapshot,
            id,
            { operationId: operation.id, claimToken },
            async (trx) => {
              const index = new CloudBackupIndexRepository(trx);
              const { auth } = await index.getOwnerRestoreAuth(snapshot.owner!);
              await this.checkOwnerRestoreItems(auth, manifest, snapshot, true, index, [id]);
            },
          );
      }
      await this.recordRestore(operation, snapshot, done, 'completed');
      await this.completeTask(operation, claimToken);
      this.settleNotices(restoreNoticeKey(operation));
      this.logger.log(
        `Cloud backup restore ${operation.id} (${snapshot.scope}) finished: ${done.files} files, ${done.skipped} already in place, ${done.replaced} moved aside`,
      );
    } catch (error) {
      if (await this.failTask(operation, claimToken, error, 'Restore from cloud backup')) {
        const message = maskMediaPath(errorMessage(error));
        await this.recordRestore(operation, snapshot, result, 'failed', message);
      }
    }
  }

  /**
   * The library side of an `asset` or `album` restore once its files are back (manifest v2): a deleted
   * item is made again from its record with its details, an item still in the library gets its details
   * back as asked, stacks that are gone are made again, and an album is made again or gets its lost
   * members back. Running it again finds the items it made in the library and changes nothing more.
   */
  private async restoreLibrary(
    manifest: CloudBackupManifest,
    snapshot: CloudBackupRestoreSnapshot,
    files: CloudBackupRestoreFile[],
    before: Map<string, CloudBackupLibraryAsset>,
    result: CloudBackupRestoreResult,
  ): Promise<CloudBackupRestoreResult> {
    if (snapshot.scope !== 'asset' && snapshot.scope !== 'album') {
      return result;
    }
    const mode = snapshot.details ?? 'keep';
    const assetIds = snapshot.assetIds ?? [];
    // read again: a resumed restore finds the items it already made in the library
    const library = await this.libraryState(assetIds);
    const current = mode === 'keep' ? new Map() : await this.index.getAssetDetails(library.keys().toArray());
    const members: string[] = [];
    const made: Array<{ assetId: string; ownerId: string; stack: CloudBackupAssetDetails['stack'] }> = [];
    let { recreated, detailsRestored } = result;

    const { originalsByAssetId, sidecarsByAssetId } = this.indexInPlaceRestoreFiles(files);

    for (const assetId of assetIds) {
      const asset = manifest.assets[assetId];
      const inLibrary = library.get(assetId);
      if (!asset) {
        continue;
      }
      if (inLibrary) {
        members.push(assetId);
        const now = current.get(assetId);
        if (asset.details && now && before.has(assetId)) {
          const changed = await this.details.putBack({
            assetId,
            ownerId: inLibrary.ownerId,
            type: now.record.type,
            current: now.details,
            backup: asset.details,
            mode,
            people: manifest.people,
          });
          detailsRestored += changed ? 1 : 0;
        }
        continue;
      }
      const original = originalsByAssetId.get(assetId);
      const record = asset.type ? readRecord(asset) : null;
      if (!record || !asset.owner || !original) {
        // a backup made before items were recorded: the file is back in place, without its record
        continue;
      }
      const sidecar = sidecarsByAssetId.get(assetId);
      const outcome = await this.details.recreate({
        assetId,
        ownerId: asset.owner,
        record,
        details: asset.details,
        sha256: original.sha256,
        size: original.size,
        originalPath: original.target,
        sidecarPath: sidecar?.target ?? null,
        people: manifest.people,
      });
      if (outcome.status === 'created') {
        recreated += 1;
        members.push(assetId);
        made.push({ assetId, ownerId: asset.owner, stack: asset.details?.stack ?? null });
      } else if (outcome.status === 'duplicate') {
        members.push(outcome.assetId);
      }
    }
    await this.details.restoreStacks(made);
    if (snapshot.scope === 'album' && snapshot.albumId) {
      await this.details.restoreAlbum({
        albumId: snapshot.albumId,
        album: manifest.albums[snapshot.albumId],
        memberIds: members,
      });
    }
    return { ...result, recreated, detailsRestored };
  }

  /** The library's current state of these assets (every one the library still has, trashed or not). */
  private async libraryState(assetIds: string[]) {
    const state = new Map<string, CloudBackupLibraryAsset>();
    for (let at = 0; at < assetIds.length; at += LIBRARY_STATE_BATCH) {
      for (const [id, asset] of await this.index.getLibraryState(assetIds.slice(at, at + LIBRARY_STATE_BATCH))) {
        state.set(id, asset);
      }
    }
    return state;
  }

  /**
   * FL-721: a backed-up key file that a restore made live (no live one was there). The person's
   * `locked_encryption` row is made to agree with it, and any key loaded for them, with the grants that
   * hang on it, is dropped everywhere (`LockedKeyChanged`), so nothing reads with a key that is not on
   * disk any more. A key file kept in the replaced folder changes nothing live.
   */
  private async onLockedKeyRestored(
    file: CloudBackupRestoreFile,
    outcome: 'written' | 'skipped' | 'replaced',
    mediaLocation: string,
  ) {
    if (file.role !== LOCKED_KEY_BACKUP_ROLE || !file.inPlace || outcome === 'skipped') {
      return;
    }
    const userId = basename(file.target, '.json');
    if (lockedKeyFilePath(mediaLocation, userId) !== file.target) {
      return;
    }
    const restored = await readLockedKeyFile(file.target, userId);
    if (restored) {
      try {
        await matchLockedEncryptionRow(this.lockedEncryptionRepository, restored, { create: true });
      } catch (error) {
        // an account that is gone has no row to match; its key file still serves the recovery CLI
        this.logger.warn(`Could not match a restored Locked key file to its account: ${errorMessage(error)}`);
      }
    }
    this.websocketRepository.serverSend('LockedKeyChanged', { userId });
  }

  private async recordRestore(
    operation: MediaOperation,
    snapshot: CloudBackupRestoreSnapshot,
    result: CloudBackupRestoreResult,
    status: FrameleafCloudBackupRestore['status'],
    error?: string,
  ) {
    if (snapshot.owner) return; // Owner jobs never replace global admin restore status/history.
    await this.updateMetadata((current) => ({
      ...current,
      lastRestore: {
        operationId: operation.id,
        scope: snapshot.scope,
        manifestKey: snapshot.manifestKey,
        status,
        at: new Date().toISOString(),
        files: result.files,
        bytes: result.bytes,
        skipped: result.skipped,
        replaced: result.replaced,
        ...(result.destination && { destination: result.destination }),
        ...(result.databaseFile && { databaseFile: result.databaseFile }),
        ...(result.recreated > 0 && { recreated: result.recreated }),
        ...(result.detailsRestored > 0 && { detailsRestored: result.detailsRestored }),
        ...(result.encryptedWithOlderKey > 0 && { encryptedWithOlderKey: result.encryptedWithOlderKey }),
        ...(result.lockedKeysKept > 0 && { lockedKeysKept: result.lockedKeysKept }),
        ...(error && { error }),
      },
    }));
  }

  /* ------------------------------------------------------------------ */
  /* FL-164: restore requests                                            */
  /* ------------------------------------------------------------------ */

  /** Reauthenticate normal credentials after remote work; owner projections never accept a shared link. */
  private async ownerBackupAuth(ownerId: string, refresh: () => Promise<AuthDto>): Promise<AuthDto> {
    const auth = await refresh();
    if (auth.sharedLink || auth.user.id !== ownerId) throw new ForbiddenException('Owner backup access required');
    return auth;
  }

  private async ownerBackupClaim() {
    const metadata = await this.requireClaim();
    const settings = (await this.readSettings()).frameleafCloud.cloudBackup;
    if (
      !settings.enabled ||
      settings.target === 'off' ||
      settings.target !== metadata.target ||
      (settings.target === 'byo-s3' && bucketRef(settings.s3.endpoint, settings.s3.bucket) !== metadata.bucketRef)
    )
      throw new ConflictException('Cloud backup is not configured');
    await this.requireKeyForRequest(metadata);
    return metadata;
  }

  private async ownerHistory(auth: AuthDto, dto: OwnerBackupHistoryDto, refresh: () => Promise<AuthDto>) {
    await this.ownerBackupAuth(auth.user.id, refresh);
    const metadata = await this.ownerBackupClaim();
    const manifest = await this.readManifestForRequest(metadata, dto.manifestKey);
    const ids = Object.entries(manifest.assets)
      .filter(([, item]) => item.owner === auth.user.id)
      .map(([id]) => id);
    const latest = await this.ownerBackupClaim();
    if (latest.bucketRef !== metadata.bucketRef || latest.keyFingerprint !== metadata.keyFingerprint)
      throw new ConflictException('Cloud backup changed during the request');
    if ((await this.index.listKeptManifests(metadata.bucketRef)).every((row) => row.key !== dto.manifestKey))
      throw new NotFoundException('Backup unavailable');
    const finalAuth = await this.ownerBackupAuth(auth.user.id, refresh);
    // Read current owner/lock/classification again after I/O and auth refresh, not an earlier browse snapshot.
    const finalStates = await this.index.getOwnerHistoryState(finalAuth, ids);
    return { metadata: latest, manifest, page: ownerBackupHistoryPage(finalAuth, manifest, finalStates, dto) };
  }

  async listOwnerHistory(
    auth: AuthDto,
    dto: OwnerBackupHistoryDto,
    refresh: () => Promise<AuthDto>,
  ): Promise<OwnerBackupHistoryResponseDto> {
    return (await this.ownerHistory(auth, dto, refresh)).page;
  }

  /** Discovery exposes only kept backups with a currently authorized history item, never global counts. */
  async listOwnerBackups(
    auth: AuthDto,
    page: OwnerBackupPageDto,
    refresh: () => Promise<AuthDto>,
  ): Promise<OwnerBackupsResponseDto> {
    await this.ownerBackupAuth(auth.user.id, refresh);
    const metadata = await this.ownerBackupClaim();
    const candidates: Array<{ manifestKey: string; manifest: CloudBackupManifest }> = [];
    // only the manifests that can hold one of the owner's trashed or deleted items are downloaded
    // ponytail: an owner with such items in every manifest still downloads every kept one per request
    const possible = await this.index.getOwnerBackupCandidates(metadata.bucketRef, auth.user.id);
    for (const row of await this.index.listKeptManifests(metadata.bucketRef)) {
      if (!possible.has(row.key)) continue;
      const found = await this.ownerHistory(auth, { manifestKey: row.key, offset: 0, limit: 1 }, refresh);
      if (found.metadata.bucketRef !== metadata.bucketRef)
        throw new ConflictException('Cloud backup changed during the request');
      candidates.push({ manifestKey: row.key, manifest: found.manifest });
    }
    const finalMetadata = await this.ownerBackupClaim();
    if (finalMetadata.bucketRef !== metadata.bucketRef || finalMetadata.keyFingerprint !== metadata.keyFingerprint)
      throw new ConflictException('Cloud backup changed during the request');
    const kept = new Map((await this.index.listKeptManifests(metadata.bucketRef)).map((row) => [row.key, row]));
    const finalAuth = await this.ownerBackupAuth(auth.user.id, refresh);
    const ids = [
      ...new Set(
        candidates.flatMap(({ manifest }) =>
          Object.entries(manifest.assets)
            .filter(([, asset]) => asset.owner === auth.user.id)
            .map(([id]) => id),
        ),
      ),
    ];
    const states = await this.index.getOwnerHistoryState(finalAuth, ids);
    const visible: OwnerBackupsResponseDto['backups'] = [];
    for (const row of candidates) {
      const record = kept.get(row.manifestKey);
      if (record && ownerBackupHistoryPage(finalAuth, row.manifest, states, { offset: 0, limit: 1 }).total > 0)
        visible.push({ manifestKey: row.manifestKey, backupDate: row.manifest.createdAt, status: record.status });
    }
    return {
      backups: visible.slice(page.offset, page.offset + page.limit),
      nextOffset: page.offset + page.limit < visible.length ? page.offset + page.limit : null,
    };
  }

  async readOwnerThumbnail(
    auth: AuthDto,
    assetId: string,
    manifestKey: string,
    refresh: () => Promise<AuthDto>,
  ): Promise<Buffer> {
    const dto = { manifestKey, limit: 100, offset: 0 };
    const found = await this.ownerHistory(auth, dto, refresh);
    const entry = found.manifest.assets[assetId];
    // A specific item is authorized using the same pre-search projection, independently of paging.
    const only = { ...found.manifest, assets: entry ? { [assetId]: entry } : {} };
    const current = await this.ownerBackupAuth(auth.user.id, refresh);
    const states = await this.index.getOwnerHistoryState(current, [assetId]);
    const file = ownerThumbnail(entry?.files ?? []);
    if (!file || ownerBackupHistoryPage(current, only, states, dto).total !== 1)
      throw new NotFoundException('Backup preview unavailable');
    // the key must be loaded here, though the backup opens with the recovery keyring's roots
    await this.requireKeyForRequest(found.metadata);
    const read = async (connection: CloudBackupConnection) => {
      await this.attachClientHistory(connection, found.metadata);
      const backup = await this.openSnapshot({ connection }, manifestKey);
      // Bounded: never more than the catalog says, and checked before a byte is returned.
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of readVaultFile(backup.repository, backup.snapshot, manifestFileObjectKey(file))) {
        size += part.length;
        if (size > file.size) throw new VaultFileError('damaged', manifestFileObjectKey(file));
        parts.push(part);
      }
      const bytes = Buffer.concat(parts);
      if (size !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
        throw new VaultFileError('damaged', manifestFileObjectKey(file));
      return bytes;
    };
    let bytes: Buffer;
    try {
      bytes =
        found.metadata.target === 'managed'
          ? await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudBackup, async () => {
              if (await this.activeBucketOperation()) throw new ConflictException('Cloud backup is busy');
              return read(
                this.managedConnection(
                  await this.cloudBackup.rotate(await this.managedApi(), 'restore'),
                  found.metadata,
                ),
              );
            })
          : await read(
              this.ownBucketConnection(found.metadata, (await this.readSettings()).frameleafCloud.cloudBackup),
            );
    } catch {
      throw new ConflictException('Backup preview unavailable');
    }
    const final = await this.ownerHistory(auth, dto, refresh);
    const finalAuth = await this.ownerBackupAuth(auth.user.id, refresh);
    const finalStates = await this.index.getOwnerHistoryState(finalAuth, [assetId]);
    const finalEntry = final.manifest.assets[assetId];
    const finalFile = ownerThumbnail(finalEntry?.files ?? []);
    const finalOnly = { ...final.manifest, assets: finalEntry ? { [assetId]: finalEntry } : {} };
    if (
      final.metadata.bucketRef !== found.metadata.bucketRef ||
      final.metadata.keyFingerprint !== found.metadata.keyFingerprint ||
      !finalFile ||
      finalFile.sha256 !== file.sha256 ||
      finalFile.size !== file.size ||
      ownerBackupHistoryPage(finalAuth, finalOnly, finalStates, dto).total !== 1
    )
      throw new NotFoundException('Backup preview unavailable');
    return bytes;
  }

  /** The kept backups a restore can be made from, newest first. */
  async listManifests(): Promise<CloudBackupManifestsResponseDto> {
    const metadata = await this.requireClaim();
    const manifests = await this.index.listKeptManifests(metadata.bucketRef);
    return {
      manifests: manifests.map((manifest) => ({
        key: manifest.key,
        status: manifest.status,
        createdAt: manifest.createdAt.toISOString(),
        finishedAt: asIso(manifest.finishedAt),
        assets: manifest.assetCount,
        files: manifest.fileCount,
        bytes: manifest.bytes,
        databaseKey: manifest.databaseKey,
      })),
    };
  }

  /**
   * The items one kept backup holds, found by file name, with whether each is in the library now. The
   * manifest is read from the bucket (with Frameleaf-managed storage, only while no other operation holds
   * the bucket: reading it rotates the key).
   */
  async listManifestItems(dto: CloudBackupManifestItemsDto): Promise<CloudBackupManifestItemsResponseDto> {
    const metadata = await this.requireClaim();
    const manifest = await this.readManifestForRequest(metadata, dto.manifestKey);
    const query = dto.query?.trim().toLowerCase() ?? '';
    const filter = dto.filter ?? 'all';
    const limit = dto.limit ?? 100;

    const candidates = Object.entries(manifest.assets).flatMap(([assetId, asset]) => {
      const original = asset.files.find((file) => file.role === 'original') ?? asset.files[0];
      if (!original) {
        return [];
      }
      const name = basename(original.path);
      return [{ assetId, asset, original, name }];
    });
    const library = await this.libraryState(candidates.map(({ assetId }) => assetId));
    // an item gone from the library is Locked as the backup recorded it
    const lockedIds = new Set(
      candidates
        .filter(({ assetId, asset }) => library.get(assetId)?.locked ?? asset.details?.visibility === 'locked')
        .map(({ assetId }) => assetId),
    );
    // a search by name never finds a Locked item, so its name cannot be guessed at
    const named = candidates.filter(
      ({ assetId, name }) => !query || (!lockedIds.has(assetId) && name.toLowerCase().includes(query)),
    );
    const stateOf = (assetId: string) => library.get(assetId)?.status ?? 'deleted';
    const byName = (a: { name: string }, b: { name: string }) =>
      compareCodeUnits(a.name.toLowerCase(), b.name.toLowerCase());
    const matching = named
      .filter(({ assetId }) => {
        const state = stateOf(assetId);
        return filter === 'all' || (filter === 'deleted' ? state === 'deleted' : state !== 'deleted');
      })
      .toSorted(
        (a, b) =>
          Number(lockedIds.has(a.assetId)) - Number(lockedIds.has(b.assetId)) ||
          (lockedIds.has(a.assetId) ? 0 : byName(a, b)) ||
          compareCodeUnits(a.assetId, b.assetId),
      );
    const page = matching.slice(0, limit);
    const owners = await this.index.getOwnerNames(
      page.map(({ asset }) => asset.owner).filter((owner): owner is string => !!owner),
    );
    const items: CloudBackupManifestItem[] = page.map(({ assetId, asset, original, name }) => ({
      assetId,
      // a Locked item is never named here, whoever looks; it can still be restored
      name: lockedIds.has(assetId) ? '' : name,
      locked: lockedIds.has(assetId),
      ownerId: asset.owner,
      ownerName: asset.owner ? (owners.get(asset.owner) ?? null) : null,
      files: asset.files.length,
      bytes: asset.files.reduce((total, file) => total + file.size, 0),
      modifiedAt: original.mtime,
      state: stateOf(assetId),
      hasDetails: !!asset.details && !!asset.type,
    }));
    return { manifestKey: dto.manifestKey, total: matching.length, items };
  }

  /**
   * The albums one kept backup records (manifest v2) that a restore can bring back: deleted ones, and
   * ones that no longer hold every item they held then. By name; a backup made before albums were
   * recorded lists none.
   */
  async listManifestAlbums(dto: CloudBackupManifestAlbumsDto): Promise<CloudBackupManifestAlbumsResponseDto> {
    const metadata = await this.requireClaim();
    const manifest = await this.readManifestForRequest(metadata, dto.manifestKey);
    const members = albumMembersOf(manifest);
    const held = await this.index.getAlbumMembers(Object.keys(manifest.albums));
    const owners = await this.index.getOwnerNames(Object.values(manifest.albums).map(({ ownerId }) => ownerId));
    const albums = Object.entries(manifest.albums).flatMap(([albumId, album]): CloudBackupManifestAlbum[] => {
      const items = members.get(albumId) ?? [];
      const now = held.get(albumId);
      const missing = now ? items.filter((assetId) => !now.has(assetId)).length : items.length;
      const state = now ? (missing > 0 ? 'missing-items' : 'complete') : 'deleted';
      if (state === 'complete') {
        return [];
      }
      return [
        {
          albumId,
          name: album.name,
          ownerId: album.ownerId,
          ownerName: owners.get(album.ownerId) ?? null,
          items: items.length,
          missing,
          state,
        },
      ];
    });
    return {
      manifestKey: dto.manifestKey,
      hasDetails: manifest.version >= 2,
      albums: albums.toSorted(
        (a, b) =>
          compareCodeUnits(a.name.toLowerCase(), b.name.toLowerCase()) || compareCodeUnits(a.albumId, b.albumId),
      ),
    };
  }

  /* ------------------------------------------------------------------ */
  /* FL-362: what each account's Cloud Backup keeps                       */
  /* ------------------------------------------------------------------ */

  /** The signed-in account's own choice, with how much of its library it keeps now. */
  getOwnSelection(auth: AuthDto): Promise<CloudBackupSelectionResponseDto> {
    return this.choices.get(auth.user.id);
  }

  /** Save the signed-in account's own choice; the next run takes it. */
  setOwnSelection(auth: AuthDto, dto: CloudBackupSelectionUpdateDto): Promise<CloudBackupSelectionResponseDto> {
    return this.choices.set(auth.user.id, dto);
  }

  /** Who's backed up: each account's numbers in the newest run's coverage, never what it chose. */
  async getCoverage(): Promise<CloudBackupCoverageResponseDto> {
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    return this.choices.coverage(identity.instanceId);
  }

  /** FL-542: read Cloud's current grant scope, never infer it from the administrator's licence. */
  async getLicenceCoverage(): Promise<CloudBackupLicenceCoverageResponseDto> {
    const unknown: CloudBackupLicenceCoverageResponseDto = { scope: 'unknown', accounts: [] };
    try {
      const binding = await readCloudLink(this.gatewayDeps());
      const { link, cloudUrl, linked } = binding;
      if (!linked || !link?.instanceId || link.heartbeat?.cloneSuspected) return unknown;
      const { instanceId, accountId, linkedAt } = link;
      const stillCurrent = async () => {
        const current = await readCloudLink(this.gatewayDeps());
        return (
          current.linked &&
          !current.link?.heartbeat?.cloneSuspected &&
          current.cloudUrl === cloudUrl &&
          current.link?.instanceId === instanceId &&
          current.link.accountId === accountId &&
          current.link.linkedAt === linkedAt
        );
      };
      const grant = await this.cloudBackup.metadata(await this.managedApi());
      // The instance identity survives relinking: bind the answer to the Cloud account and link too.
      if (!(await stillCurrent())) return unknown;
      // FL-2355: Cloud answered that this server has no backup storage yet, which is a step to take,
      // not a check that could not be made.
      if (!grant) return { ...unknown, unknownReason: 'not-set-up' };
      if (grant.coverage.scope !== 'users') return { scope: grant.coverage.scope, accounts: [] };
      const fingerprints = new Set(grant.coverage.userFingerprints);
      const accounts = await this.selection.listAccounts();
      if (!(await stillCurrent())) return unknown;
      return {
        scope: 'users',
        accounts: accounts
          .filter((account) => !account.deletedAt && fingerprints.has(backupUserFingerprint(instanceId, account.id)))
          .map((account) => ({ userId: account.id, name: account.name })),
      };
    } catch (error) {
      // FL-2355: Cloud answered that the account has no Cloud Backup plan; say so, as Remote access does.
      if (cloudErrorCode(error) === 'entitlement-missing') return { ...unknown, unknownReason: 'no-plan' };
      // Offline, revoked, unsupported and malformed responses must not look like all/none coverage.
      return unknown;
    }
  }

  /** Why the items this database holds have no original in a kept backup, counted per account. */
  async listManifestExclusions(dto: CloudBackupExclusionsDto): Promise<CloudBackupExclusionsResponseDto> {
    const metadata = await this.requireClaim();
    const manifest = await this.readManifestForRequest(metadata, dto.manifestKey);
    return this.choices.exclusions(manifest, dto.manifestKey);
  }

  /** The signed-in account's own items without an original in a kept backup, with why. */
  async listOwnExclusions(
    auth: AuthDto,
    dto: OwnerBackupExclusionsDto,
    refresh: () => Promise<AuthDto>,
  ): Promise<OwnerBackupExclusionsResponseDto> {
    await this.ownerBackupAuth(auth.user.id, refresh);
    const metadata = await this.ownerBackupClaim();
    const manifest = await this.readManifestForRequest(metadata, dto.manifestKey);
    const finalAuth = await this.ownerBackupAuth(auth.user.id, refresh);
    return this.choices.ownerExclusions(finalAuth.user.id, manifest, dto);
  }

  private ownerRestoreHash(asset: CloudBackupManifest['assets'][string], manifest: CloudBackupManifest): string {
    return ownerRestoreHash(asset, manifest);
  }

  private async checkOwnerRestoreItems(
    auth: AuthDto,
    manifest: CloudBackupManifest,
    snapshot: CloudBackupRestoreSnapshot,
    resumed: boolean,
    index = this.index,
    ids = snapshot.assetIds ?? [],
  ) {
    return checkOwnerRestoreItems(auth, manifest, snapshot, resumed, index, ids);
  }

  async startOwnerRestore(
    auth: AuthDto,
    dto: { manifestKey: string; assetIds: string[] },
    refresh: () => Promise<AuthDto>,
  ) {
    if (dto.assetIds.length === 0 || dto.assetIds.length > 100 || new Set(dto.assetIds).size !== dto.assetIds.length)
      throw new BadRequestException('Choose 1 to 100 distinct backup items');
    const current = await this.ownerBackupAuth(auth.user.id, refresh);
    if (!current.session?.hasElevatedPermission || current.apiKey)
      throw new ForbiddenException('Unlock with your PIN to restore backup items');
    const metadata = await this.ownerBackupClaim();
    const manifest = await this.readManifestForRequest(metadata, dto.manifestKey);
    const snapshot: CloudBackupRestoreSnapshot = {
      version: 1,
      bucketRef: metadata.bucketRef,
      keyFingerprint: metadata.keyFingerprint,
      manifestKey: dto.manifestKey,
      scope: 'asset',
      assetIds: dto.assetIds,
      details: 'replace',
      owner: {
        ownerId: current.user.id,
        sessionId: current.session.id,
        current: await this.index.getOwnerRestoreIdentities(dto.assetIds),
        assetHashes: Object.fromEntries(
          dto.assetIds.map((id) => [
            id,
            manifest.assets[id] ? this.ownerRestoreHash(manifest.assets[id], manifest) : '',
          ]),
        ),
      },
    };
    await this.checkOwnerRestoreItems(await this.ownerBackupAuth(auth.user.id, refresh), manifest, snapshot, false);
    const latest = await this.ownerBackupClaim();
    if (latest.bucketRef !== snapshot.bucketRef || latest.keyFingerprint !== snapshot.keyFingerprint)
      throw new ConflictException('Cloud backup changed during the request');
    if ((await this.index.listKeptManifests(snapshot.bucketRef)).every((row) => row.key !== snapshot.manifestKey))
      throw new NotFoundException('Backup unavailable');
    const outcome = await this.operations.createExclusive(
      {
        ownerId: auth.user.id,
        kind: RESTORE_KIND,
        destination: MediaOperationDestination.Local,
        destinationDetail: null,
        label: 'Restore own backup items',
        assetId: null,
        resultAssetId: null,
        retryOfId: null,
        projectId: null,
        revisionId: null,
        snapshot: snapshot as unknown as Record<string, unknown>,
        settings: {},
        estimate: null,
        result: emptyRestoreResult() as unknown as Record<string, unknown>,
        totalUnits: null,
      },
      DatabaseLock.FrameleafCloudBackup,
      { alsoKinds: [KIND] },
    );
    if (!('created' in outcome)) throw new ConflictException('Another backup operation is running');
    return { operationId: outcome.created.id, status: outcome.created.status };
  }

  /** Same short current-authority guard for read preflight and final file publication. */
  private async withOwnerRestoreFile(
    operation: MediaOperation,
    claimToken: string,
    manifest: CloudBackupManifest,
    snapshot: CloudBackupRestoreSnapshot,
    file: CloudBackupRestoreFile,
    publish: () => Promise<'written' | 'skipped' | 'replaced'>,
  ) {
    if (!file.assetId) throw new Error('Owner restore item unavailable');
    await this.ownerBackupClaim();
    return this.index.withOwnerRestore(
      snapshot.owner!,
      snapshot,
      file.assetId,
      { operationId: operation.id, claimToken },
      async (trx) => {
        const scoped = new CloudBackupIndexRepository(trx);
        const { auth, storageLabel } = await scoped.getOwnerRestoreAuth(snapshot.owner!);
        await this.checkOwnerRestoreItems(auth, manifest, snapshot, true, scoped, [file.assetId!]);
        const current = await trx
          .selectFrom('asset')
          .select(['originalPath', 'isExternal', 'libraryId', 'ownerId'])
          .where('id', '=', file.assetId!)
          .executeTakeFirst();
        const roots = [
          StorageCore.getFolderLocation(StorageFolder.Upload, auth.user.id),
          StorageCore.getLibraryFolder({ id: auth.user.id, storageLabel }),
        ];
        if (file.role === 'original' && current && current.originalPath !== file.target)
          throw new Error('Owner restore destination changed');
        await assertOwnerRestorePath(roots, file.target);
        return new PhysicalFileRepository(trx).withOwnerRestorePath(
          file.target,
          file.assetId!,
          auth.user.id,
          async () => {
            await assertOwnerRestorePath(roots, file.target);
            return publish();
          },
        );
      },
    );
  }

  private indexInPlaceRestoreFiles(files: CloudBackupRestoreFile[]): {
    originalsByAssetId: Map<string, CloudBackupRestoreFile>;
    sidecarsByAssetId: Map<string, CloudBackupRestoreFile>;
  } {
    const originalsByAssetId = new Map<string, CloudBackupRestoreFile>();
    const sidecarsByAssetId = new Map<string, CloudBackupRestoreFile>();
    for (const file of files) {
      if (!file.inPlace || !file.assetId) {
        continue;
      }
      if (file.role === 'original' && !originalsByAssetId.has(file.assetId)) {
        originalsByAssetId.set(file.assetId, file);
      } else if (file.role === 'sidecar' && !sidecarsByAssetId.has(file.assetId)) {
        sidecarsByAssetId.set(file.assetId, file);
      }
    }
    return { originalsByAssetId, sidecarsByAssetId };
  }

  private async restoreOwnerLibrary(
    operation: MediaOperation,
    claimToken: string,
    manifest: CloudBackupManifest,
    snapshot: CloudBackupRestoreSnapshot,
    files: CloudBackupRestoreFile[],
    result: CloudBackupRestoreResult,
  ): Promise<CloudBackupRestoreResult> {
    const owner = snapshot.owner!;
    let { recreated, detailsRestored } = result;
    const { originalsByAssetId, sidecarsByAssetId } = this.indexInPlaceRestoreFiles(files);
    for (const assetId of snapshot.assetIds ?? []) {
      const jobs: OwnerRestoreDetailsContext['jobs'] = [];
      const originalFile = originalsByAssetId.get(assetId);
      if (!originalFile) throw new Error('Owner restore original unavailable');
      await this.withOwnerRestoreFile(operation, claimToken, manifest, snapshot, originalFile, () =>
        Promise.resolve('skipped'),
      );
      const evidence = await captureOwnerRestoreFile(originalFile.target, async (target) =>
        (await this.cryptoRepository.hashFile(target, 'sha256')).toString('hex'),
      );
      if (evidence.sha256 !== originalFile.sha256) throw new Error('Owner restore original changed');
      await this.ownerBackupClaim();
      const outcome = await this.index.withOwnerRestore(
        owner,
        snapshot,
        assetId,
        { operationId: operation.id, claimToken },
        async (trx) => {
          const index = new CloudBackupIndexRepository(trx);
          const { auth, storageLabel } = await index.getOwnerRestoreAuth(owner);
          await this.checkOwnerRestoreItems(auth, manifest, snapshot, true, index, [assetId]);
          const roots = [
            StorageCore.getFolderLocation(StorageFolder.Upload, auth.user.id),
            StorageCore.getLibraryFolder({ id: auth.user.id, storageLabel }),
          ];
          await assertOwnerRestorePath(roots, originalFile.target);
          await assertOwnerRestoreFile(originalFile.target, evidence.identity);
          return new PhysicalFileRepository(trx).withOwnerRestorePath(
            originalFile.target,
            assetId,
            owner.ownerId,
            async () => {
              await assertOwnerRestoreFile(originalFile.target, evidence.identity);
              const current = (await index.getAssetDetails([assetId])).get(assetId);
              const context: OwnerRestoreDetailsContext = { db: trx, ownerId: owner.ownerId, jobs };
              const asset = manifest.assets[assetId];
              for (const { id: albumId } of asset.details!.albums) {
                await this.details.restoreAlbum({ albumId, album: manifest.albums[albumId], memberIds: [] }, context);
              }
              if (current) {
                const changed = await this.details.putBack(
                  {
                    assetId,
                    ownerId: owner.ownerId,
                    type: current.record.type,
                    current: current.details,
                    backup: asset.details!,
                    mode: 'replace',
                    people: manifest.people,
                  },
                  context,
                );
                await assertOwnerRestoreFile(originalFile.target, evidence.identity);
                await new AssetRepository(trx).update({
                  id: assetId,
                  status: AssetStatus.Active,
                  deletedAt: null,
                  ...restoredChecksum(readRecord(asset), originalFile.sha256),
                });
                await assertOwnerRestoreFile(originalFile.target, evidence.identity);
                return { recreated: 0, detailsRestored: changed ? 1 : 0 };
              }
              const original = originalsByAssetId.get(assetId);
              if (!original) throw new Error('Owner restore destination unavailable');
              const record = readRecord(asset)!;
              const sidecar = sidecarsByAssetId.get(assetId);
              const made = await this.details.recreate(
                {
                  assetId,
                  ownerId: owner.ownerId,
                  record,
                  details: asset.details,
                  sha256: original.sha256,
                  size: original.size,
                  originalPath: original.target,
                  sidecarPath: sidecar?.target ?? null,
                  people: manifest.people,
                },
                context,
              );
              if (made.status !== 'created') throw new Error('Owner restore item could not be recreated');
              await assertOwnerRestoreFile(originalFile.target, evidence.identity);
              return { recreated: made.status === 'created' ? 1 : 0, detailsRestored: 0 };
            },
          );
        },
      );
      recreated += outcome.recreated;
      detailsRestored += outcome.detailsRestored;
      result = { ...result, recreated, detailsRestored };
      if ((await this.checkpointTask(operation, claimToken, result, restoreUnits(result))) !== 'continue')
        throw new Error('Owner restore interrupted');
      await this.jobRepository.queueAll(jobs);
    }
    return { ...result, recreated, detailsRestored };
  }

  /**
   * Queue a restore from a kept backup. Refused while any other backup operation or restore is unfinished,
   * and in own-memory mode until the key is loaded.
   */
  async startRestore(auth: AuthDto, dto: CloudBackupRestoreDto): Promise<CloudBackupStatusResponseDto> {
    const metadata = await this.requireClaim();
    const kept = await this.index.listKeptManifests(metadata.bucketRef);
    const manifest = kept.find(({ key }) => key === dto.manifestKey);
    if (!manifest) {
      throw new NotFoundException('This backup is not one of the kept backups.');
    }
    if (dto.scope === 'asset' && dto.assetIds?.length !== 1) {
      throw new BadRequestException('Choose exactly one item to restore in place.');
    }
    if (dto.scope === 'album' && (!dto.albumId || dto.assetIds?.length)) {
      throw new BadRequestException('Choose one album to restore.');
    }
    if (dto.details && dto.scope !== 'asset' && dto.scope !== 'album') {
      throw new BadRequestException('Only an item or an album restore brings details back.');
    }
    if ((dto.scope === 'database' || dto.scope === 'library') && dto.assetIds?.length) {
      throw new BadRequestException('A database or whole-library restore does not take items.');
    }
    if ((dto.scope === 'database' || dto.scope === 'library') && !manifest.databaseKey) {
      throw new BadRequestException('This backup has no database dump to restore.');
    }
    if (dto.paths && (dto.scope !== 'files' || dto.assetIds)) {
      throw new BadRequestException('Files and folders are restored on their own, with no items chosen.');
    }
    if (dto.folder && !dto.paths) {
      throw new BadRequestException('Only chosen files and folders go to another folder.');
    }
    await this.requireKeyForRequest(metadata);
    let assetIds = dto.scope === 'files' || dto.scope === 'asset' ? (dto.assetIds ?? null) : null;
    if (dto.scope === 'album') {
      const backedUp = await this.readManifestForRequest(metadata, dto.manifestKey);
      if (!backedUp.albums[dto.albumId!]) {
        throw new NotFoundException(
          backedUp.version >= 2
            ? 'This backup does not hold the album.'
            : 'This backup was made before albums were recorded in backups. Choose a newer backup.',
        );
      }
      assetIds = albumMembersOf(backedUp).get(dto.albumId!) ?? [];
    }

    const snapshot: CloudBackupRestoreSnapshot = {
      version: 1,
      bucketRef: metadata.bucketRef,
      keyFingerprint: metadata.keyFingerprint,
      manifestKey: dto.manifestKey,
      scope: dto.scope,
      assetIds,
      ...(dto.paths && { paths: dto.paths, folder: dto.folder ?? null }),
      ...(dto.scope === 'album' && { albumId: dto.albumId }),
      ...((dto.scope === 'asset' || dto.scope === 'album') && { details: dto.details ?? 'keep' }),
    };
    const outcome = await this.operations.createExclusive(
      {
        ownerId: auth.user.id,
        kind: RESTORE_KIND,
        destination: MediaOperationDestination.Local,
        destinationDetail: null,
        // never an item's name: a Locked item must not be named in Activity
        label: RESTORE_LABEL[dto.scope],
        assetId: null,
        resultAssetId: null,
        retryOfId: null,
        projectId: null,
        revisionId: null,
        snapshot: snapshot as unknown as Record<string, unknown>,
        settings: { bucket: metadata.bucket },
        estimate: null,
        result: emptyRestoreResult() as unknown as Record<string, unknown>,
        totalUnits: null,
      },
      DatabaseLock.FrameleafCloudBackup,
      { alsoKinds: [KIND] },
    );
    if (!('created' in outcome)) {
      throw new ConflictException(
        'Another cloud backup operation or restore is running. Restore when it has finished.',
      );
    }
    this.logger.log(`Restore ${outcome.created.id} (${dto.scope}) from ${dto.manifestKey} queued by ${auth.user.id}`);
    return this.getStatus();
  }

  /** A manifest for a request: from the bucket, once; managed storage only while nothing else holds it. */
  private async readManifestForRequest(metadata: FrameleafCloudBackup, key: string): Promise<CloudBackupManifest> {
    const kept = await this.index.listKeptManifests(metadata.bucketRef);
    if (kept.every((manifest) => manifest.key !== key)) {
      throw new NotFoundException('This backup is not one of the kept backups.');
    }
    const cached = this.cachedManifest(metadata, key);
    if (cached) {
      return cached;
    }
    const manifest = await this.readForRequest(
      metadata,
      async (connection) => (await this.openSnapshot({ connection }, key)).manifest,
    );
    this.manifestCache = { bucketRef: metadata.bucketRef, key, binding: this.manifestBinding(metadata), manifest };
    return manifest;
  }

  private manifestBinding(metadata: FrameleafCloudBackup) {
    return JSON.stringify([
      metadata.bucketRef,
      metadata.region,
      metadata.bucket,
      metadata.keyFingerprint,
      metadata.managed?.storageId ?? null,
      metadata.managed?.location?.locationId ?? null,
    ]);
  }

  private cachedManifest(metadata: FrameleafCloudBackup, key: string) {
    const cache = this.manifestCache;
    return cache?.bucketRef === metadata.bucketRef &&
      cache.key === key &&
      cache.binding === this.manifestBinding(metadata)
      ? cache.manifest
      : undefined;
  }

  /**
   * Reads from the bucket for an API request. With Frameleaf-managed storage the read key is rotated in under
   * the bucket lock, so only while no operation holds the bucket.
   */
  private async readForRequest<T>(
    metadata: FrameleafCloudBackup,
    use: (connection: CloudBackupConnection) => Promise<T>,
  ): Promise<T> {
    await this.requireKeyForRequest(metadata);
    const read = async (connection: CloudBackupConnection) => {
      try {
        await this.attachClientHistory(connection, metadata);
        return await use(connection);
      } catch (error) {
        throw this.asRequestError(error);
      }
    };
    if (metadata.target === 'managed') {
      // A new key revokes the one a running operation holds: under the bucket lock, which every operation
      // is created under and every rotation takes, nothing else can hold the bucket while this reads.
      return this.databaseRepository.withLock(DatabaseLock.FrameleafCloudBackup, async () => {
        if (await this.activeBucketOperation()) {
          throw new ConflictException(
            'Wait for the running cloud backup operation to finish before browsing a backup.',
          );
        }
        let connection: CloudBackupConnection;
        try {
          connection = this.managedConnection(
            await this.cloudBackup.rotate(await this.managedApi(), 'restore'),
            metadata,
          );
        } catch (error) {
          throw new ConflictException(this.refusalOf(error).message);
        }
        return read(connection);
      });
    }
    const { frameleafCloud } = await this.readSettings();
    let connection: CloudBackupConnection;
    try {
      connection = this.ownBucketConnection(metadata, frameleafCloud.cloudBackup);
    } catch (error) {
      throw new ConflictException(errorMessage(error));
    }
    return read(connection);
  }

  /** FL-1677: the item ids of a backup that are Locked: as the library has them now, else as the backup recorded. */
  private async lockedItems(manifest: CloudBackupManifest) {
    const ids = Object.keys(manifest.assets);
    const library = await this.libraryState(ids);
    return new Set(ids.filter((id) => library.get(id)?.locked ?? manifest.assets[id].details?.visibility === 'locked'));
  }

  /** FL-1677: the paths of the files of a backup's Locked items, never named by a browse. */
  private async lockedPaths(manifest: CloudBackupManifest) {
    const locked = await this.lockedItems(manifest);
    return new Set([...locked].flatMap((id) => manifest.assets[id].files.map((file) => resolve(file.path))));
  }

  /**
   * FL-1677: what one folder held in a kept backup, read from that folder's tree alone (the catalog only to
   * leave out the files of Locked items, from this server's copy when it has one).
   */
  async browse(dto: CloudBackupBrowseDto): Promise<CloudBackupBrowseResponseDto> {
    const metadata = await this.requireClaim();
    const kept = await this.index.listKeptManifests(metadata.bucketRef);
    if (kept.every(({ key }) => key !== dto.manifestKey)) {
      throw new NotFoundException('This backup is not one of the kept backups.');
    }
    const { entries, manifest } = await this.readForRequest(metadata, async (connection) => {
      const named = parseSnapshotObjectKey(dto.manifestKey);
      if (!named || named.vaultId !== connection.vaultId) {
        throw new NotFoundException('This is not one of this server’s backups.');
      }
      const repository = await this.openRepository({ connection });
      const snapshot = await readVaultSnapshot(repository, named.key, connection.trustedManifests?.[dto.manifestKey]);
      const catalog = this.cachedManifest(metadata, dto.manifestKey) ?? (await readVaultCatalog(repository, snapshot));
      try {
        return { entries: await browseBackup(repository, snapshot, dto.path), manifest: catalog };
      } catch (error) {
        if (error instanceof Error && error.message === 'No such folder in this backup') {
          throw new NotFoundException('This backup holds no such folder.');
        }
        throw error;
      }
    });
    this.manifestCache = {
      bucketRef: metadata.bucketRef,
      key: dto.manifestKey,
      binding: this.manifestBinding(metadata),
      manifest,
    };
    const locked = await this.lockedPaths(manifest);
    const shown = entries.filter((entry) => entry.type === 'folder' || !locked.has(resolve(dto.path, entry.name)));
    const offset = dto.offset ?? 0;
    return {
      path: dto.path,
      total: shown.length,
      entries: shown.slice(offset, offset + (dto.limit ?? 500)),
      hiddenLocked: entries.length - shown.length,
    };
  }

  /** FL-1677: each different copy of one file the kept backups hold, newest first. A Locked item's file is refused. */
  async getFileVersions(dto: CloudBackupFileVersionsDto): Promise<CloudBackupFileVersionsResponseDto> {
    const metadata = await this.requireClaim();
    const kept = await this.index.listKeptManifests(metadata.bucketRef);
    if (kept.length === 0) {
      return { versions: [] };
    }
    const newest = await this.readManifestForRequest(metadata, kept[0].key);
    if ((await this.lockedPaths(newest)).has(resolve(dto.path))) {
      throw new ForbiddenException('The earlier versions of a Locked item are not listed.');
    }
    const versions = await this.readForRequest(metadata, async (connection) => {
      const repository = await this.openRepository({ connection });
      const snapshots = [];
      for (const { key } of kept) {
        const named = parseSnapshotObjectKey(key);
        if (named && named.vaultId === connection.vaultId) {
          snapshots.push({
            key,
            snapshot: await readVaultSnapshot(repository, named.key, connection.trustedManifests?.[key]),
          });
        }
      }
      return fileVersions(repository, snapshots, dto.path);
    });
    const created = new Map(kept.map(({ key, createdAt }) => [key, createdAt]));
    return {
      versions: versions.map(({ snapshotKey, size, modifiedAt }) => ({
        manifestKey: snapshotKey,
        createdAt: (created.get(snapshotKey) ?? new Date(0)).toISOString(),
        size,
        modifiedAt,
      })),
    };
  }

  /**
   * FL-164: `frameleaf-admin cloud-backup restore`, for disaster recovery on a server whose web app is not
   * running (or whose database is empty): everything comes from the bucket and the key alone. The key
   * must open the bucket's claim; the newest manifest (or the one named) is read, its files are
   * restored in place under the media folder and its database dump into `<media>/backups`, each checked
   * against its SHA-256. With `restoreDatabase` the dump is then restored through the maintenance
   * restore's own procedure. Nothing is recorded as a cloud backup claim: set cloud backup up again
   * afterwards, which reclaims the same bucket.
   */
  async restoreFromBucket(
    options: CloudBackupBareMetalRestore,
    report: (line: string) => void,
  ): Promise<CloudBackupRestoreResult & { manifestKey: string; databaseRestored: boolean }> {
    if (options.managed) throw new Error('Managed mode only exports this server’s configured backup.');
    const key = parseBackupKey(options.key);
    const file = options.key.trimStart().startsWith('{')
      ? (JSON.parse(options.key) as {
          instanceId?: string;
          bucket?: string;
          client?: unknown;
          recovery?: unknown;
          offlineManifest?: { key: string; sha256: string };
        })
      : {};
    const connection: CloudBackupConnection = options.offlineDirectory
      ? {
          endpoint: 'https://offline.invalid',
          region: '',
          bucket: options.s3.bucket,
          accessKeyId: '',
          secretAccessKey: '',
          offlineDirectory: join(options.offlineDirectory, 'objects'),
        }
      : await this.connectionFor(options.s3);
    if (file.bucket && file.bucket !== connection.bucket)
      throw new Error('Recovery key file belongs to another bucket');
    // FL-1676: the backups open with the recovery key file's backup keys; the recovery code alone is not enough
    const ring = file.client ? parseClientBackupKeys(file.client, key, file.instanceId ?? '') : null;
    if (!ring) throw new Error('Restoring needs the complete recovery key file, with its backup keys.');
    connection.vaultId = ring.vaultId;
    connection.recoveryKeys = ring.keys;
    connection.recoveryKeyVersion = ring.current;
    const history = await this.recoveryHistory(connection, key, file.recovery);
    if (history) {
      selectBackupSnapshot(history);
      if (connection.vaultId !== history.anchor.vaultId) throw new Error('Recovery history belongs to another vault');
      connection.trustedManifests = Object.fromEntries(
        history.snapshots.map(({ descriptor }) => [descriptor.manifest.objectKey, descriptor.manifest]),
      );
    }
    if (!options.offlineDirectory) {
      const marker = await this.store.readMarker(connection, keyFingerprint(key));
      if (marker.instanceId !== connection.vaultId) throw new Error('Recovery vault does not match the claimed bucket');
      report(
        `The key opens bucket ${connection.bucket}, claimed by server ${marker.instanceId} on ${marker.claimedAt}.`,
      );
    }
    const bucket = { bucketRef: bucketRef(connection.endpoint, connection.bucket), connection, bucketKey: key };
    const repository = await this.openRepository(bucket);
    const newest = (await repository.listSnapshots()).at(-1);
    const manifestKey =
      options.manifestKey ??
      (options.offlineDirectory ? file.offlineManifest?.key : undefined) ??
      (history
        ? selectBackupSnapshot(history).record.descriptor.manifest.objectKey
        : newest && snapshotObjectKey(connection.vaultId, newest.key));
    if (!manifestKey) throw new Error('No backup is stored here.');
    if (history) {
      const selected = selectBackupSnapshot(history, manifestKey);
      report(
        selected.historical
          ? 'Restoring the explicitly selected historical snapshot.'
          : 'Restoring the locally anchored latest snapshot.',
      );
      if (selected.newerUnanchoredHistory)
        report('Newer unanchored history exists; it has not been selected as current.');
    } else {
      report('No signed history was given: the backup is checked only by its own encryption.');
    }
    const { manifest, read } = await this.openSnapshot(bucket, manifestKey, repository);
    report(
      `Restoring ${manifestKey}: ${Object.keys(manifest.assets).length} items${manifest.database ? ' and the database' : ''}.`,
    );

    const operationId = `command-${compactIso(new Date())}`;
    const mediaLocation = StorageCore.getMediaLocation();
    const plan = restorePlan({
      manifest,
      scope: options.scope,
      assetIds: null,
      operationId,
      mediaLocation,
      currentOriginals: new Map(),
    });
    let reportedAt = 0;
    const result = await this.restorer.restore({
      read,
      manifest,
      scope: options.scope,
      files: plan.files,
      destination: plan.destination,
      mediaLocation,
      backupsFolder: StorageCore.getBaseFolder(StorageFolder.Backups),
      operationId,
      start: emptyRestoreResult(),
      checkpoint: (current) => {
        if (Date.now() - reportedAt >= 5000) {
          reportedAt = Date.now();
          report(`${current.files} of ${current.filesTotal} files restored and checked.`);
        }
        return Promise.resolve(true);
      },
    });
    if (!result) {
      throw new Error('The restore stopped before it finished.');
    }
    report(
      `${result.files} files restored and checked: ${result.skipped} were already in place, ${result.replaced} were moved aside to ${join(mediaLocation, RESTORE_REPLACED_FOLDER, operationId)}.`,
    );

    let databaseRestored = false;
    if (options.restoreDatabase && result.databaseFile) {
      report(`Restoring the database from ${result.databaseFile}…`);
      await this.databaseBackup.restoreDatabaseBackup(result.databaseFile, (action, progress) =>
        report(`Database ${action}: ${Math.round(progress * 100)}%`),
      );
      databaseRestored = true;
      // FL-362: the restored database is this backup's own, with the decision it was made by
      try {
        for (const line of exclusionLines(await this.choices.exclusions(manifest, manifestKey))) {
          report(line);
        }
      } catch (error) {
        report(`Could not say why some items have no original in this backup: ${errorMessage(error)}`);
      }
    }
    return { ...result, manifestKey, databaseRestored };
  }

  /**
   * Export this server's backups and their recovery authority to a folder, without changing remote storage
   * (FL-1676): a copy of the whole repository, checked by opening the chosen backup in the copy, and a key file
   * that pins it. `restoreFromBucket` with `offlineDirectory` restores from the copy.
   * ponytail: the whole repository is copied, every kept backup with it; copy one backup's packs if exports
   * of large libraries become common.
   */
  async exportFromBucket(options: CloudBackupBareMetalRestore, destination: string) {
    if (options.offlineDirectory) throw new Error('Export requires the source storage bucket');
    if (options.managed && options.restoreDatabase)
      throw new Error('Managed mode only exports this server’s configured backup.');
    const root = parseBackupKey(options.key);
    const original = JSON.parse(options.key) as {
      format: string;
      instanceId: string;
      bucket: string;
      client?: unknown;
      recovery?: unknown;
    };
    const ring = parseClientBackupKeys(original.client, root, original.instanceId);
    if (!ring) throw new Error('Export needs the complete recovery key file, with its backup keys.');
    let connection: CloudBackupConnection;
    if (options.managed) {
      const metadata = await this.requireClaim();
      if (metadata.target !== 'managed') throw new Error('This server has no managed backup to export.');
      if (
        original.instanceId !== metadata.instanceId ||
        original.bucket !== metadata.bucket ||
        keyFingerprint(root) !== metadata.keyFingerprint
      )
        throw new Error('The recovery file does not match this server’s managed backup.');
      connection = this.managedConnection(
        await this.cloudBackup.rotate(await this.managedApi(), 'restore'),
        metadata,
        'restore',
      );
    } else {
      connection = await this.connectionFor(options.s3);
    }
    const marker = await this.store.readMarker(connection, keyFingerprint(root));
    if (marker.instanceId !== original.instanceId || original.bucket !== connection.bucket)
      throw new Error('Export key file does not match this vault');
    connection.vaultId = marker.instanceId;
    connection.recoveryKeys = ring.keys;
    connection.recoveryKeyVersion = ring.current;
    const history = await this.recoveryHistory(connection, root, original.recovery, options.managed);
    if (history) {
      connection.trustedManifests = Object.fromEntries(
        history.snapshots.map(({ descriptor }) => [descriptor.manifest.objectKey, descriptor.manifest]),
      );
    }
    const source = this.store.store(connection, marker.instanceId);
    const newest = (await source.list('s/'))
      .map(({ key }) => key)
      .toSorted(compareCodeUnits)
      .at(-1);
    const key =
      options.manifestKey ??
      (history
        ? selectBackupSnapshot(history).record.descriptor.manifest.objectKey
        : newest && snapshotObjectKey(marker.instanceId, newest));
    if (!key) throw new Error('No backup is stored in this bucket.');
    const trusted = history ? selectBackupSnapshot(history, key).record.descriptor.manifest : undefined;

    await mkdir(destination, { mode: 0o700 });
    await flushBuddyDirectory(dirname(destination));
    const objects = join(destination, 'objects');
    const copy = dirStore(objects);
    let copied = 0;
    for (const prefix of ['config', 'i/', 'p/', 's/']) {
      for (const object of await source.list(prefix)) {
        await copy.put(object.key, await source.get(object.key));
        advanceExecutionProgress(object.size);
        copied++;
      }
    }
    // The copy is checked as a restore would read it: the chosen backup opens, byte for byte as recorded.
    const offline = { ...connection, offlineDirectory: objects };
    const checked = await this.openSnapshot({ connection: offline }, key);
    if (checked.manifest.instanceId !== marker.instanceId) throw new Error('Exported manifest vault mismatch');
    const named = parseSnapshotObjectKey(key)!;
    const sha256 =
      trusted?.ciphertextSha256 ??
      createHash('sha256')
        .update(await copy.get(named.key))
        .digest('hex');
    const kit = {
      ...original,
      ...(history && { recovery: history }),
      offlineManifest: { key, sha256 },
    };
    await writeBuddyFile(join(destination, 'key-file.json'), JSON.stringify(kit, null, 2), true);
    return { manifestKey: key, objects: copied };
  }

  /* ------------------------------------------------------------------ */
  /* FL-164: key escrow                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * Keep a copy of the bucket key with Frameleaf Cloud, wrapped under a passphrase with scrypt (server key
   * mode only). The copy is checked to open with the passphrase before it is sent; the passphrase itself
   * is never stored or sent.
   */
  async storeEscrow(auth: AuthDto, dto: CloudBackupEscrowDto): Promise<CloudBackupStatusResponseDto> {
    this.requireEditableConfig();
    const metadata = await this.requireClaim();
    if (metadata.keyMode !== 'server') {
      throw new BadRequestException('Key escrow is only available when this server generates its own backup key.');
    }
    const problem = escrowPassphraseProblem(dto.passphrase);
    if (problem) {
      throw new BadRequestException(problem);
    }
    const key = await this.loadKey(metadata);
    if (!key) {
      throw new ConflictException(
        'The backup key file is missing from this server. Restore it from the key file or recovery kit first.',
      );
    }
    const ring = this.clientKeys.get(metadata.keyFingerprint);
    const content = ring
      ? await this.keys.read(identityDirectory(this.configRepository), metadata.keyFingerprint)
      : null;
    if (ring && !content)
      throw new ConflictException('The complete recovery key file is missing, so no incomplete escrow was sent.');
    const history = ring
      ? mergeBackupHistory(
          await readBackupHistory(this.clientHistoryPath(metadata.bucketRef)),
          this.importedHistory.get(metadata.keyFingerprint),
        )
      : null;
    const kit = content ? JSON.stringify({ ...JSON.parse(content), ...(history && { recovery: history }) }) : null;
    const blob = kit
      ? await wrapBackupRecoveryKit(kit, dto.passphrase, metadata.keyMode)
      : await wrapBucketKey(key, dto.passphrase);
    if (
      kit
        ? (await unwrapBackupRecoveryKit(blob, dto.passphrase)) !== kit
        : !(await unwrapBucketKey(blob, dto.passphrase)).equals(key)
    ) {
      throw new ConflictException('The key copy could not be checked, so it was not sent.');
    }
    const { frameleafCloud } = await this.readSettings();
    try {
      const api = await this.managedApi();
      await this.cloudBackup.putSettings(api, {
        keyMode: 'server',
        scheduleEnabled: frameleafCloud.cloudBackup.enabled,
      });
      if (kit) await this.cloudBackup.putRecoveryPackage(api, backupRecoveryPackageSchema.parse(blob));
      else await this.cloudBackup.putEscrow(api, blob);
    } catch (error) {
      throw new ConflictException(this.refusalOf(error).message);
    }
    await this.setEscrowConfig(true);
    await this.updateMetadata((current) => ({
      ...current,
      escrow: { storedAt: new Date().toISOString(), ...(ring && { keyVersion: ring.current }) },
    }));
    this.logger.log(`Cloud backup key escrow stored with Frameleaf Cloud by ${auth.user.id}`);
    return this.getStatus();
  }

  /**
   * The signed snapshot history behind every encrypted backup. Your own bucket has no other copy of it, so an
   * encrypted restore after losing this server needs it in the recovery file; it holds no key material.
   */
  async getRecoveryHistory(dto: CloudBackupRecoveryHistoryRequestDto = {}): Promise<CloudBackupRecoveryHistoryDto> {
    const metadata = await this.requireClaim();
    try {
      const saved = dto.recovery ? backupRecoveryHistorySchema.parse(JSON.parse(dto.recovery)) : undefined;
      const history = mergeBackupHistory(
        mergeBackupHistory(
          await readBackupHistory(this.clientHistoryPath(metadata.bucketRef)),
          this.importedHistory.get(metadata.keyFingerprint),
        ),
        saved,
      );
      if (history && history.anchor.vaultId !== metadata.instanceId)
        throw new Error('Recovery history belongs to another vault');
      return { history: history ? JSON.stringify(history) : null };
    } catch (error) {
      throw new BadRequestException(`This recovery file’s backup history can’t be used: ${errorMessage(error)}`);
    }
  }

  /** Remove the key copy from Frameleaf Cloud. A copy that is already gone counts as removed. */
  async removeEscrow(auth: AuthDto): Promise<CloudBackupStatusResponseDto> {
    this.requireEditableConfig();
    const metadata = await this.requireClaim();
    try {
      await this.deleteCloudEscrow(metadata.instanceId);
    } catch (error) {
      if (!(error instanceof FrameleafCloudError && error.status === 404)) {
        throw new ConflictException(this.refusalOf(error).message);
      }
    }
    await this.setEscrowConfig(false);
    await this.updateMetadata(({ escrow: _escrow, ...current }) => current);
    this.logger.log(`Cloud backup key escrow removed from Frameleaf Cloud by ${auth.user.id}`);
    return this.getStatus();
  }

  private async deleteCloudEscrow(vaultId: string) {
    const api = await this.managedApi();
    for (const remove of [
      () => this.cloudBackup.deleteEscrow(api),
      () => this.cloudBackup.deleteRecoveryPackages(api, vaultId),
    ]) {
      try {
        await remove();
      } catch (error) {
        if (!(error instanceof FrameleafCloudError && error.status === 404)) throw error;
      }
    }
  }

  private async setEscrowConfig(escrow: boolean) {
    const { oldConfig, newConfig } = await this.databaseRepository.withLock(
      DatabaseLock.SystemConfigUpdate,
      async () => {
        const result = await withEffectiveConfigWrite(this.configRepos(), async (repos) => {
          const current = await readConfig(repos);
          const next = structuredClone(current);
          next.frameleafCloud.cloudBackup.escrow = escrow;
          const saved = await updateConfig(repos, next);
          return { oldConfig: current, newConfig: saved };
        });
        // FL-146 (FL-66): listed in the settings history as a Frameleaf Cloud change, under the same lock
        await recordConfigHistory(this.historyRecorder(), result.oldConfig, result.newConfig, undefined, {
          kind: 'settings',
          source: 'frameleaf-cloud',
        });
        return result;
      },
    );
    await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
  }

  /* ------------------------------------------------------------------ */
  /* FL-1337: Library care puts one lost original back                   */
  /* ------------------------------------------------------------------ */

  /**
   * FL-1337: put one lost or changed original back for Library care's fix job, from the newest kept Cloud
   * Backup that holds the photo's own bytes. The copy is fetched into a private file beside the original's
   * path (the store checks it against the backup's SHA-256 as it arrives), proven against the asset's own
   * checksum, and published without replacing anything: a changed file at that path is moved aside into the
   * owner's Library care folder first (`retainedPath`). The asset row is not changed. Nothing waits for the
   * bucket: `busy` while a backup operation or restore holds it.
   *
   * Not a restore operation: `startRestore` and `startOwnerRestore` can replace current files and bring back
   * deleted items, so they need an administrator or an unlocked owner. This can only put back a file whose
   * bytes are proven to be that photo's own. Buddy Backup is not asked (its restore needs an unlocked owner).
   */
  // ponytail: system-run single-file restore; never replaces, verified against the asset's own checksum
  async restoreLostOriginal(assetId: string): Promise<LostOriginalRestore> {
    const row = await this.index.getRestoreTarget(assetId);
    const target: LostOriginalTarget | undefined = row && { assetId, ...row };
    if (!target || !isRestorableOriginal(target)) {
      return { outcome: 'skipped' };
    }
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata) {
      return { outcome: 'not-set-up' };
    }
    const oldest = (await this.index.listKeptManifests(metadata.bucketRef)).at(-1);
    const since = oldest ? { since: oldest.createdAt.toISOString() } : {};
    const candidates = lostOriginalCandidates(
      await this.index.getKeptOriginals(metadata.bucketRef, assetId),
      target.checksum,
    );
    if (candidates.length === 0) {
      return { outcome: 'not-in-backup', ...since };
    }
    if (await holdsOwnBytes(this.cryptoRepository, target)) {
      // back already (its drive came back, or a copy was put there): nothing to fetch, nothing moved
      return { outcome: 'restored', ...since };
    }
    const read = () => this.readLostOriginal(metadata, target, candidates, since);
    // Each managed read rotates the restore key, which revokes the one before: two fixes at once would revoke
    // each other's, so this process makes them one after another.
    return metadata.target === 'managed' ? this.oneManagedReadAtATime(read) : read();
  }

  /** The bucket opened, and the candidates tried in turn until one puts the photo's own bytes back. */
  private async readLostOriginal(
    metadata: FrameleafCloudBackup,
    target: LostOriginalTarget,
    candidates: Array<{ key: string; sha256: string }>,
    since: { since?: string },
  ): Promise<LostOriginalRestore> {
    const bucket = await this.openForLostOriginal(metadata);
    if (typeof bucket === 'string') {
      return { outcome: bucket };
    }
    const manifests = new Map<string, Awaited<ReturnType<CloudBackupService['openSnapshot']>>>();
    try {
      for (const candidate of candidates) {
        const placed = await this.restoreLostOriginalFrom(bucket, target, candidate, manifests);
        if (placed === 'busy') {
          return { outcome: 'busy' };
        }
        if (placed) {
          this.logger.log(`Library care put the original of ${target.assetId} back from cloud backup ${candidate.key}`);
          return { outcome: 'restored', ...since, ...placed };
        }
      }
    } catch (error) {
      const refusal = bucketRefusal(error);
      if (!refusal) {
        throw error;
      }
      this.logger.warn(`Cloud backup could not be read to put back ${target.assetId}: ${errorMessage(error)}`);
      return { outcome: refusal };
    }
    return { outcome: 'not-in-backup', ...since };
  }

  /** `read` after every managed lost-original read this process started before it has ended. */
  private oneManagedReadAtATime<T>(read: () => Promise<T>): Promise<T> {
    const turn = this.managedLostOriginalReads.then(read);
    this.managedLostOriginalReads = turn.catch(() => {});
    return turn;
  }

  /**
   * One kept backup's copy of a lost original, put in place. Undefined when this backup does not hold the
   * photo's own bytes after all (its manifest or object is gone or damaged, or other bytes came back); `busy`
   * when the drive the original belongs on cannot be reached now. The fetched file is always removed.
   */
  private async restoreLostOriginalFrom(
    bucket: { connection: CloudBackupConnection; bucketKey: Buffer },
    target: LostOriginalTarget,
    candidate: { key: string; sha256: string },
    manifests: Map<string, Awaited<ReturnType<CloudBackupService['openSnapshot']>>>,
  ): Promise<'busy' | { retainedPath?: string } | undefined> {
    const lacks = (error: unknown) => {
      if (!backupLacksFile(error)) {
        throw error;
      }
      this.logger.warn(`Cloud backup ${candidate.key} lacks ${target.assetId}'s original: ${errorMessage(error)}`);
    };
    let backup = manifests.get(candidate.key);
    if (!backup) {
      try {
        // the repository is opened once for every candidate of this read
        backup = await this.openSnapshot(bucket, candidate.key, manifests.values().next().value?.repository);
      } catch (error) {
        lacks(error);
        return;
      }
      manifests.set(candidate.key, backup);
    }
    const { manifest } = backup;
    const file = manifest.assets[target.assetId]?.files.find(
      ({ role, sha256 }) => role === 'original' && sha256 === candidate.sha256,
    );
    if (!file) {
      return;
    }
    // Review Focus 1: nothing is written under an unplugged drive, whose empty mount point would take the file
    if (!(await isFileRootReachable(this.storageRepository, target.originalPath, []))) {
      return 'busy';
    }
    const folder = dirname(target.originalPath);
    await mkdir(folder, { recursive: true });
    const staged = join(folder, `.cloud-restore-${randomUUID()}.tmp`);
    try {
      try {
        await backup.read(manifestFileObjectKey(file), staged, file.sha256);
      } catch (error) {
        lacks(error);
        return;
      }
      if (!(await this.cryptoRepository.hashFileMatching(staged, target.checksum)).equals(target.checksum)) {
        this.logger.warn(`Cloud backup ${candidate.key} holds other bytes than ${target.assetId}'s original`);
        return;
      }
      return await placeLostOriginal(
        { crypto: this.cryptoRepository, logger: this.logger, storage: this.storageRepository },
        target,
        staged,
      );
    } finally {
      await rm(staged, { force: true });
    }
  }

  /**
   * FL-1337: the claimed bucket for one system read, or why not. `busy` while a backup operation or restore
   * holds it, never waited for (a run can hold it for hours), and while managed storage asks to wait.
   * `not-set-up` when this server cannot read it: no key here, settings that no longer name the claimed
   * bucket, or managed storage that refuses it.
   */
  private async openForLostOriginal(
    metadata: FrameleafCloudBackup,
  ): Promise<'busy' | 'not-set-up' | { connection: CloudBackupConnection; bucketKey: Buffer }> {
    const bucketKey = await this.loadKeyOrAsk(metadata);
    if (!bucketKey) {
      return 'not-set-up';
    }
    let connection: CloudBackupConnection;
    if (metadata.target === 'managed') {
      // A new key revokes the one a running operation holds, so each one is asked for while nothing holds the
      // bucket, renewals included: a key that expires or is revoked meanwhile stops this read as busy.
      const rotate = () =>
        this.whileBucketIsFree(async () => this.cloudBackup.rotate(await this.managedApi(), 'restore'));
      let grant: BackupGrantResponse | 'busy';
      try {
        grant = await rotate();
      } catch (error) {
        const refusal = this.refusalOf(error);
        this.logger.log(`Cloud backup cannot be read for Library care now: ${refusal.message}`);
        return refusal.retryAfterMs === null ? 'not-set-up' : 'busy';
      }
      if (grant === 'busy') {
        return 'busy';
      }
      connection = {
        ...this.managedConnection(grant, metadata),
        managedCredentials: managedBackupSession(grant, 'restore', async () => {
          const next = await rotate();
          if (next === 'busy') {
            throw new ManagedBackupAuthorizationError('A cloud backup operation holds the bucket.', FIX_WAIT_MS);
          }
          return next;
        }),
      };
    } else {
      if ((await this.whileBucketIsFree(() => Promise.resolve(true))) === 'busy') {
        return 'busy';
      }
      try {
        connection = this.ownBucketConnection(metadata, (await this.readSettings()).frameleafCloud.cloudBackup);
      } catch (error) {
        this.logger.log(`Cloud backup cannot be read for Library care now: ${errorMessage(error)}`);
        return 'not-set-up';
      }
    }
    await this.attachClientHistory(connection, metadata);
    return { connection, bucketKey };
  }

  /** `work`, while no backup operation or restore holds the bucket; `busy`, without waiting, while one does. */
  private async whileBucketIsFree<T>(work: () => Promise<T>): Promise<T | 'busy'> {
    const held = await this.databaseRepository.holdLock(DatabaseLock.FrameleafCloudBackup);
    if (!held) {
      return 'busy';
    }
    try {
      return (await this.activeBucketOperation()) ? 'busy' : await work();
    } finally {
      await held.release();
    }
  }

  /** A backup operation or restore that is unfinished, of either kind. */
  private async activeBucketOperation() {
    return (await this.operations.getActiveOfKind(KIND)) ?? (await this.operations.getActiveOfKind(RESTORE_KIND));
  }

  /** The bucket key for a request, or a refusal that says to load it (own-memory) or restore it. */
  private async requireKeyForRequest(metadata: FrameleafCloudBackup): Promise<Buffer> {
    const key = await this.loadKeyOrAsk(metadata);
    if (key) {
      return key;
    }
    throw new ConflictException(
      metadata.keyMode === 'own-memory'
        ? 'Load the backup key first. This server does not keep it.'
        : 'The backup key file is missing from this server. Restore it from the key file or recovery kit.',
    );
  }

  private async updateMetadata(change: (current: FrameleafCloudBackup) => FrameleafCloudBackup) {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafCloudBackup, async () => {
      const current = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
      if (current) {
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafCloudBackup, change(current));
      }
    });
  }

  private notify(notice: {
    level: NotificationLevel;
    title: string;
    description: string;
    dedupeKey: string;
    dedupeDays?: number;
    type?: NotificationType;
    /** FL-406: the notice in each recipient's language; title and description stay the English fallback. */
    systemTemplate: SystemNotificationTemplate;
    /** The server job the notice is about, so devices can offer Retry or Pause for it. */
    job?: PushJobRef;
  }) {
    const { job, ...adminNotice } = notice;
    this.eventRepository
      .emit('AdminNotify', { type: NotificationType.BackupFailed, ...adminNotice })
      .catch((error) => this.logger.warn(`Could not notify administrators: ${errorMessage(error)}`));
    // FL-228: every such notice means cloud backup needs the owner; their devices hear it too
    this.eventRepository
      .emit('PushNotify', {
        type: PushEventType.BackupNeedsAttention,
        admins: true,
        title: notice.title,
        body: notice.description,
        systemTemplate: notice.systemTemplate,
        data: { reason: notice.dedupeKey, ...pushJobData(job) },
        dedupeKey: `cloud-backup-attention/${notice.dedupeKey}`,
      })
      .catch((error) => this.logger.warn(`Could not notify administrators' devices: ${errorMessage(error)}`));
  }

  /** FL-2491: a run that succeeded takes the notices of the failed ones before it away. */
  private settleNotices(...dedupeKeys: string[]) {
    this.eventRepository
      .emit('AdminNoticeSettled', { dedupeKeys })
      .catch((error) => this.logger.warn(`Could not clear settled notices: ${errorMessage(error)}`));
  }

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * The bucket key, or null when it is not available: in own-memory mode until it is unlocked on this
   * worker; in the stored modes when the key file is missing. A key that does not match the claim's
   * fingerprint is never used.
   */
  private async loadKey(metadata: FrameleafCloudBackup, forOperation = false): Promise<Buffer | null> {
    if (metadata.keyMode === 'own-memory') {
      if (this.keyDiscoveryFor(metadata).requiredVersion > (this.clientKeys.get(metadata.keyFingerprint)?.current ?? 0))
        return null;
      const key = this.keyChannel.getKey(metadata);
      if (key && forOperation) {
        const copy = Buffer.from(key);
        this.operationKeys.add(copy);
        return copy;
      }
      return key;
    }
    const content = await this.keys.read(identityDirectory(this.configRepository), metadata.keyFingerprint);
    if (!content) {
      return null;
    }
    const key = parseBackupKey(content);
    if (keyFingerprint(key) !== metadata.keyFingerprint) {
      key.fill(0);
      return null;
    }
    this.readClientKeys(content, key, metadata.instanceId);
    return key;
  }

  private clearMemoryKey() {
    this.keyChannel.clear();
    this.clientKeys.clear();
    this.importedHistory.clear();
    this.keyDiscovery.clear();
    this.wakeKeyWaiters();
  }

  private memoryRecovery(file: string, key: Buffer, vaultId: string): Buffer | null {
    const fingerprint = keyFingerprint(key);
    const client = this.readClientKeys(file, key, vaultId, false) ?? this.clientKeys.get(fingerprint);
    const parsed = file.trimStart().startsWith('{') ? (JSON.parse(file) as { recovery?: unknown }) : {};
    const history = mergeBackupHistory(
      this.importedHistory.get(fingerprint) ?? null,
      parsed.recovery ? backupRecoveryHistorySchema.parse(parsed.recovery) : undefined,
    );
    if (!client && !history) return null;
    const recovery = Buffer.from(
      JSON.stringify({
        format: CLOUD_BACKUP_KEY_FILE_FORMAT,
        key: key.toString('base64'),
        ...(client && { client }),
        ...(history && { recovery: history }),
      }),
    );
    if (recovery.length > 16_384) {
      recovery.fill(0);
      throw new BadRequestException('The complete backup recovery key file is too large.');
    }
    return recovery;
  }

  private clearOperationKeys() {
    for (const key of this.operationKeys) key.fill(0);
    this.operationKeys.clear();
  }

  /**
   * The own-memory key, asking the other workers for it when this one does not hold it (a restarted
   * worker): the request goes out at most every ten seconds and waits up to `keyAskMs` for an answer.
   */
  private async loadKeyOrAsk(metadata: FrameleafCloudBackup): Promise<Buffer | null> {
    const key = await this.loadKey(metadata);
    if (key || metadata.keyMode !== 'own-memory') {
      return key;
    }
    if (!(await this.requestKey(metadata))) {
      return null;
    }
    if (this.keyAskMs > 0 && !(await this.loadKey(metadata))) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.keyWaiters.delete(done);
          resolve();
        };
        this.keyWaiters.add(done);
        const timer = setTimeout(done, this.keyAskMs);
      });
    }
    return this.loadKey(metadata);
  }

  private clientHistoryPath(bucket: string) {
    return join(
      identityDirectory(this.configRepository),
      `cloud-backup-history-${createHash('sha256').update(bucket).digest('hex')}.json`,
    );
  }

  /**
   * FL-697: a saved recovery file or escrow copy holds history only up to when it was saved. Managed
   * storage also reads the signed records Frameleaf Cloud keeps, accepting only those that verify against
   * the pinned keys and chain from the saved anchor. Unreachable or refused records keep the saved history.
   */
  private async withCloudHistory(history: BackupRecoveryHistory | null) {
    if (!history) return history;
    try {
      const remote = await this.cloudBackup.listSnapshots(
        await this.managedApi(),
        history.anchor.vaultId,
        history.anchor.sequence,
      );
      const extended = extendBackupHistory(history, remote);
      if (extended.refused)
        this.logger.warn('Frameleaf Cloud returned backup snapshot history that does not verify; it was not used.');
      return extended.history;
    } catch (error) {
      this.logger.warn(`Could not read backup snapshot history from Frameleaf Cloud: ${errorMessage(error)}`);
      return history;
    }
  }

  private async recoveryHistory(connection: CloudBackupConnection, key: Buffer, imported: unknown, managed = false) {
    const physical = bucketRef(connection.endpoint, connection.bucket);
    let local = await readBackupHistory(this.clientHistoryPath(physical));
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (
      metadata &&
      metadata.bucket === connection.bucket &&
      metadata.keyFingerprint === keyFingerprint(key) &&
      (!connection.vaultId || metadata.instanceId === connection.vaultId) &&
      (connection.offlineDirectory || metadata.target === 'managed' || metadata.bucketRef === physical)
    )
      local = mergeBackupHistory(
        await readBackupHistory(this.clientHistoryPath(metadata.bucketRef)),
        local ?? undefined,
      );
    let history = mergeBackupHistory(local, imported ? backupRecoveryHistorySchema.parse(imported) : undefined);
    if (managed) history = await this.withCloudHistory(history);
    if (history && connection.vaultId && history.anchor.vaultId !== connection.vaultId)
      throw new Error('Recovery history belongs to another vault');
    return history;
  }

  private async attachClientHistory(
    connection: CloudBackupConnection,
    metadata: FrameleafCloudBackup,
    imported = this.importedHistory.get(metadata.keyFingerprint),
  ) {
    const local = await readBackupHistory(this.clientHistoryPath(metadata.bucketRef));
    let history = mergeBackupHistory(local, imported);
    if (metadata.target === 'managed') history = await this.withCloudHistory(history);
    if (history) {
      if (history.anchor.instanceId !== metadata.instanceId || history.anchor.vaultId !== metadata.instanceId)
        throw new Error('Backup history belongs to another server');
      connection.trustedManifests = Object.fromEntries(
        history.snapshots.map(({ descriptor }) => [descriptor.manifest.objectKey, descriptor.manifest]),
      );
      connection.trustedManifestHead = selectBackupSnapshot(history).record.descriptor.manifest.objectKey;
      if (history !== local) await writeBackupHistory(this.clientHistoryPath(metadata.bucketRef), history);
    }
  }

  /**
   * FL-1676: add a stored backup to this server's signed history of backups, and Frameleaf Cloud's copy. The
   * backup's number is its place in that history, chosen when the run started: a history that moved on
   * meanwhile (another server writing here) refuses the record instead of reordering anything.
   */
  private async recordClientSnapshot(
    run: Run,
    stored: { versionId: string | null; ciphertextSha256: string },
    keyVersion: number,
  ) {
    if (!stored.versionId || stored.versionId === 'null')
      throw new Error('Cloud backups require storage versioning and an exact version receipt.');
    const objectKey = run.progress.result.manifestKey!;
    const named = parseSnapshotObjectKey(objectKey)!;
    const path = this.clientHistoryPath(run.metadata.bucketRef);
    const history = mergeBackupHistory(
      await readBackupHistory(path),
      this.importedHistory.get(run.metadata.keyFingerprint),
    );
    const existing = history?.snapshots.find(
      (record) => record.descriptor.snapshotId === run.progress.result.manifestId,
    );
    if (existing) {
      if (
        existing.descriptor.manifest.objectKey !== objectKey ||
        existing.descriptor.manifest.versionId !== stored.versionId ||
        existing.descriptor.manifest.ciphertextSha256 !== stored.ciphertextSha256
      )
        throw new Error('Completed snapshot differs from its trusted receipt');
      if (run.metadata.target === 'managed') await this.reportSnapshot(history!, existing);
      return;
    }
    const prior = history && selectBackupSnapshot(history).record;
    if ((prior?.descriptor.sequence ?? 0) + 1 !== named.sequence)
      throw new Error('The signed history of backups moved on during this backup. Back up again.');
    const identity = await loadInstanceIdentity(this.gatewayDeps());
    if (identity.instanceId !== run.metadata.instanceId)
      throw new Error('Backup signing identity belongs to another server');
    const signer = this.instanceIdentityRepository.currentSigner();
    const record = signBackupSnapshot(
      {
        version: 2,
        instanceId: run.metadata.instanceId,
        vaultId: run.metadata.instanceId,
        snapshotId: run.progress.result.manifestId!,
        sequence: named.sequence,
        previousDigest: prior?.digest ?? null,
        createdAt: new Date().toISOString(),
        manifest: {
          format: 'frameleaf-repository',
          formatVersion: 1,
          keyVersion,
          objectKey,
          versionId: stored.versionId,
          ciphertextSha256: stored.ciphertextSha256,
        },
        signerKid: signer.kid,
      },
      signer,
    );
    const extended = appendBackupSnapshot(history, record);
    await writeBackupHistory(path, extended);
    if (run.metadata.target === 'managed') await this.reportSnapshot(extended, record);
  }

  /**
   * Report a record of the signed history to Frameleaf Cloud. Cloud takes each record only after the one before
   * it, so when it says this one does not follow its newest, the records it never received (a report that failed
   * after the record was signed here) go first, oldest first. A record it already has is accepted again.
   */
  private async reportSnapshot(history: BackupRecoveryHistory, record: BackupSnapshotRecord) {
    const api = await this.managedApi();
    try {
      await this.cloudBackup.reportSnapshot(api, record);
    } catch (error) {
      if (cloudErrorCode(error) !== 'snapshot-conflict') throw error;
      const { vaultId, sequence } = record.descriptor;
      const last = await this.cloudBackup.lastReportedSnapshot(api, vaultId);
      const missed = history.snapshots
        .filter(({ descriptor }) => descriptor.sequence > last && descriptor.sequence < sequence)
        .toSorted((a, b) => a.descriptor.sequence - b.descriptor.sequence);
      if (missed.length === 0) throw error;
      for (const earlier of missed) {
        await this.cloudBackup.reportSnapshot(api, earlier);
      }
      this.logger.log(`Reported ${missed.length} earlier cloud backup(s) to Frameleaf Cloud`);
      await this.cloudBackup.reportSnapshot(api, record);
    }
  }

  private readClientKeys(file: string, legacyKey: Buffer, vaultId: string, cache = true) {
    const parsed = file.trimStart().startsWith('{')
      ? (JSON.parse(file) as { client?: unknown; recovery?: unknown })
      : {};
    const ring = parseClientBackupKeys(parsed.client, legacyKey, vaultId);
    const previous = this.clientKeys.get(keyFingerprint(legacyKey));
    if (
      ring &&
      previous &&
      (ring.current < previous.current ||
        Object.entries(previous.keys).some(([version, key]) => ring.keys[version] !== key))
    )
      throw new Error('The recovery keyring must retain every loaded historical root');
    let history;
    if (parsed.recovery) {
      history = backupRecoveryHistorySchema.parse(parsed.recovery);
      selectBackupSnapshot(history);
      if (history.anchor.vaultId !== vaultId) throw new Error('Recovery history vault mismatch');
      history = mergeBackupHistory(this.importedHistory.get(keyFingerprint(legacyKey)) ?? null, history);
    }
    if (cache) {
      if (ring) this.clientKeys.set(keyFingerprint(legacyKey), ring);
      if (history) this.importedHistory.set(keyFingerprint(legacyKey), history);
    }
    return ring;
  }

  private keyDiscoveryFor(metadata: Pick<FrameleafCloudBackup, 'instanceId' | 'bucketRef' | 'keyFingerprint'>) {
    const binding = JSON.stringify([metadata.instanceId, metadata.bucketRef, metadata.keyFingerprint]);
    let state = this.keyDiscovery.get(binding);
    if (!state) {
      state = { requiredVersion: 0, lastAskAt: 0, lastAskVersion: 0 };
      this.keyDiscovery.set(binding, state);
    }
    return state;
  }

  /** Rate-limited signed discovery. No raw/recovery key enters a database event or fallback row. */
  private async requestKey(metadata: FrameleafCloudBackup): Promise<boolean> {
    const discovery = this.keyDiscoveryFor(metadata);
    const current = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (current?.keyMode !== 'own-memory' || this.keyDiscoveryFor(current) !== discovery || this.stopping) return false;
    const now = Date.now();
    const minimumVersion = discovery.requiredVersion;
    if (
      this.stopping ||
      (minimumVersion <= discovery.lastAskVersion && now - discovery.lastAskAt < KEY_ASK_INTERVAL_MS)
    ) {
      return false;
    }
    discovery.lastAskAt = now;
    discovery.lastAskVersion = minimumVersion;
    const request = await this.keyChannel.request(metadata, minimumVersion).catch(() => {
      this.logger.warn('Backup worker identity unavailable; check the private FRAMELEAF_IDENTITY_DIR mount.');
      return null;
    });
    if (!request || this.stopping) {
      return false;
    }
    this.websocketRepository.serverSend('CloudBackupKeyRequest', request);
    return true;
  }

  /** Write and read back the key file of a stored key mode (0600). */
  private async storeKey(
    mode: Exclude<CloudBackupKeyMode, 'own-memory'>,
    key: Buffer,
    options: { instanceId: string; bucket: string; keyFile?: string },
  ): Promise<{ created: boolean }> {
    const file = backupKeyFile({
      key,
      instanceId: options.instanceId,
      bucket: options.bucket,
      mode,
      createdAt: new Date(),
    });
    try {
      const ring = this.readClientKeys(options.keyFile ?? '', key, options.instanceId, false);
      const imported = options.keyFile?.trimStart().startsWith('{')
        ? (JSON.parse(options.keyFile) as { recovery?: unknown }).recovery
        : undefined;
      const result = await this.keys.write(
        identityDirectory(this.configRepository),
        keyFingerprint(key),
        JSON.stringify(
          { ...file, ...(ring && { client: ring }), ...(Boolean(imported) && { recovery: imported }) },
          null,
          2,
        ),
      );
      this.readClientKeys(options.keyFile ?? '', key, options.instanceId);
      return result;
    } catch (error) {
      throw new BadRequestException(`The backup key could not be stored on this server: ${errorMessage(error)}`);
    }
  }

  private parseKey(value: string): Buffer {
    try {
      return parseBackupKey(value);
    } catch (error) {
      throw new BadRequestException(errorMessage(error));
    }
  }

  /** The connection for your own bucket; an empty secret uses the stored one for the same bucket and key. */
  private async connectionFor(s3: CloudBackupS3): Promise<CloudBackupConnection> {
    const endpoint = withoutTrailingSlashes(s3.endpoint.trim());
    const bucket = s3.bucket.trim();
    const accessKeyId = s3.accessKeyId.trim();
    let secretAccessKey = s3.secretAccessKey;
    if (!secretAccessKey) {
      const stored = (await this.readSettings()).frameleafCloud.cloudBackup.s3;
      if (stored.endpoint === endpoint && stored.bucket === bucket && stored.accessKeyId === accessKeyId) {
        secretAccessKey = stored.secretAccessKey;
      }
    }
    const problem = s3SettingsProblem({ endpoint, bucket, accessKeyId, secretAccessKey });
    if (problem) {
      throw new BadRequestException(problem);
    }
    return { endpoint, region: signingRegion(endpoint, s3.region ?? ''), bucket, accessKeyId, secretAccessKey };
  }

  private asRequestError(error: unknown) {
    if (error instanceof CloudBackupClaimError) {
      return new ConflictException(error.message);
    }
    if (error instanceof CloudBackupStoreError) {
      if (error.status === 403 || error.status === 401) {
        return new BadRequestException('The storage provider refused these credentials for this bucket.');
      }
      if (error.status === 404) {
        return new BadRequestException('The storage provider has no bucket by that name.');
      }
      return new BadRequestException(`The bucket could not be checked: ${error.message}`);
    }
    return error;
  }

  /** Setup and turning off change the settings, which a configuration file holds instead when one is in use. */
  private requireEditableConfig() {
    if (this.configRepository.getEnv().configFile) {
      throw new BadRequestException('Cannot update configuration while FRAMELEAF_CONFIG_FILE is in use');
    }
  }

  private async requireClaim(): Promise<FrameleafCloudBackup> {
    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudBackup);
    if (!metadata) {
      throw new BadRequestException('Cloud backup is not set up.');
    }
    return metadata;
  }

  /** A backup operation or (FL-164) a restore, for pause, resume and cancel. */
  private async requireRun(id: string): Promise<MediaOperation> {
    const operation =
      (await this.operations.getOfKind(id, KIND)) ?? (await this.operations.getOfKind(id, RESTORE_KIND));
    if (!operation) {
      throw new NotFoundException('Backup run not found');
    }
    return operation;
  }

  private mapLastRun(run: FrameleafCloudBackupRun) {
    return {
      operationId: run.operationId,
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt ?? null,
      uploaded: run.uploaded,
      skipped: run.skipped,
      // a file kept from the backup before is not in this one as it is now
      missing: run.missing + (run.kept ?? 0),
      bytesUploaded: run.bytesUploaded,
      error: run.error ?? null,
    };
  }

  private mapActiveRun(operation: MediaOperation) {
    const task = taskOf(operation);
    const result = parseRunResult(operation.result);
    const checked = (operation.result as { checked?: unknown } | null)?.checked;
    return {
      operationId: operation.id,
      // FL-879: a drill reads the backup like a check; `drill` says which (the task values stay as they were)
      task: task === 'drill' ? 'verify' : task,
      drill: task === 'drill',
      state: runState(operation.status as MediaOperationStatus, !!operation.pauseRequestedAt),
      phase: result.phase,
      progress: Number(operation.progress ?? 0),
      uploaded: task === 'backup' ? result.uploaded : 0,
      skipped: task === 'backup' ? result.skipped : 0,
      bytesUploaded: task === 'backup' ? result.bytesUploaded : 0,
      checked: (task === 'verify' || task === 'drill') && typeof checked === 'number' ? checked : 0,
    };
  }

  private mapActiveRestore(operation: MediaOperation) {
    const snapshot = operation.snapshot as Partial<CloudBackupRestoreSnapshot>;
    const result = { ...emptyRestoreResult(), ...(operation.result as Partial<CloudBackupRestoreResult> | null) };
    return {
      operationId: operation.id,
      state: runState(operation.status as MediaOperationStatus, !!operation.pauseRequestedAt),
      scope: snapshot.scope ?? 'files',
      progress: Number(operation.progress ?? 0),
      files: result.files,
      filesTotal: result.filesTotal,
      bytes: result.bytes,
      bytesTotal: result.bytesTotal,
    };
  }

  private mapLastRestore(restore: FrameleafCloudBackupRestore) {
    return {
      ...restore,
      destination: restore.destination ?? null,
      databaseFile: restore.databaseFile ?? null,
      recreated: restore.recreated ?? 0,
      detailsRestored: restore.detailsRestored ?? 0,
      encryptedWithOlderKey: restore.encryptedWithOlderKey ?? 0,
      lockedKeysKept: restore.lockedKeysKept ?? 0,
      error: restore.error ?? null,
    };
  }

  private gatewayDeps() {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };
  }

  private historyRecorder() {
    return {
      systemMetadataRepository: this.systemMetadataRepository,
      cryptoRepository: this.cryptoRepository,
      logger: this.logger,
    };
  }

  private configRepos() {
    return {
      configRepo: this.configRepository,
      metadataRepo: this.systemMetadataRepository,
      logger: this.logger,
    };
  }

  private readSettings() {
    return getConfig(this.configRepos(), { withCache: false });
  }
}

/** FL-164: a message with the media folder as a path prefix written `<media>`, never a longer name. */
const maskMediaPath = (message: string) => {
  const media = StorageCore.getMediaLocation().replace(/\/+$/, '');
  if (!media) {
    return message;
  }
  const escaped = media.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`);
  return message.replaceAll(new RegExp(String.raw`${escaped}(?=/|$|[\s'",:;)])`, 'g'), '<media>');
};

/** FL-164: what a checkpoint of a verification, a clean-up or a restore decided. */
type TaskCheckpoint = 'continue' | 'cancelled' | 'stopped';

/** FL-164: the claimed bucket opened for one operation. */
type OpenedBucket = CloudBackupBucket & {
  clientKeys?: ClientBackupKeys;
  metadata: FrameleafCloudBackup;
  settings: SystemConfig['frameleafCloud']['cloudBackup'];
  readOnly: boolean;
  /** FL-362: the accounts the licence lets this operation back up. */
  licence: BackupLicenceScope;
};

/** FL-164: what a restore's Activity row counts: files, and progress by bytes. */
const restoreUnits = (result: CloudBackupRestoreResult) => ({
  processed: result.files,
  total: result.filesTotal,
  progress: result.bytesTotal > 0 ? (result.bytes / result.bytesTotal) * 100 : 0,
});

/** FL-164 (manifest v2): each album's items in a backup, in the manifest's order. */
const albumMembersOf = (manifest: CloudBackupManifest) => {
  const members = new Map<string, string[]>();
  for (const [assetId, asset] of Object.entries(manifest.assets)) {
    for (const { id } of asset.details?.albums ?? []) {
      const items = members.get(id) ?? [];
      items.push(assetId);
      members.set(id, items);
    }
  }
  return members;
};

/**
 * FL-362: what a restore says about the items it brought back without an original, by reason and per
 * account (counts only). A deliberate exclusion is never an error.
 */
const exclusionLines = (exclusions: CloudBackupExclusionsResponseDto): string[] => {
  const { totals } = exclusions;
  if (totals.selection + totals.licence + totals.notCommitted + totals.unknown === 0) {
    return ['Every item in the restored library has its original in this backup.'];
  }
  const describe = (counts: CloudBackupExclusionsResponseDto['totals']) =>
    [
      counts.selection > 0 && `${counts.selection} not backed up by the account's selection`,
      counts.licence > 0 && `${counts.licence} not backed up: no licence for the account`,
      counts.notCommitted > 0 && `${counts.notCommitted} not backed up yet`,
      counts.unknown > 0 && `${counts.unknown} not in this backup, reason unknown`,
    ]
      .filter(Boolean)
      .join(', ');
  return [
    `Items restored without an original: ${describe(totals)}.${exclusions.decisionKnown ? '' : ' This backup was made before backups recorded their choices.'}`,
    ...exclusions.accounts.map((account) => `  ${account.name || account.userId}: ${describe(account)}.`),
  ];
};

/** FL-164: a restore's Activity label. Never an item's name, which a Locked item must not show. */
const RESTORE_LABEL: Record<CloudBackupRestoreSnapshot['scope'], string> = {
  files: 'Restore from cloud backup',
  asset: 'Restore an item from cloud backup',
  album: 'Restore an album from cloud backup',
  database: 'Restore the database from cloud backup',
  library: 'Restore the whole library from cloud backup',
};

const READ_ONLY_REASONS: Record<string, string> = {
  purge_hold: ' while its deletion is on hold',
  entitlement: ' because the Frameleaf Cloud plan has lapsed',
  unlinked: ' because it was unlinked',
  suspended: ' because it is suspended',
  purging: ' because its backups are being deleted',
  plan_full: ' because the Frameleaf plan is full: new items wait until the plan is upgraded',
};

/** FL-164: why managed storage is read-only, as a phrase, when Frameleaf Cloud said. */
const readOnlyReason = (metadata: FrameleafCloudBackup) =>
  READ_ONLY_REASONS[metadata.managed?.readOnlyReason ?? ''] ?? '';

/** FL-164: the refusal a check-in's suspicion stands for, worded as Frameleaf Cloud's own answer is. */
const cloneSuspectedError = () =>
  new FrameleafCloudError(
    MlAdmissionRefusal.CloudUnavailable,
    409,
    'clone suspected',
    errorEnvelopeSchema.parse({ code: 'clone_suspected' }),
  );

type Run = {
  clientKeys?: ClientBackupKeys;
  id: string;
  claimToken: string;
  operation: MediaOperation;
  metadata: FrameleafCloudBackup;
  connection: CloudBackupConnection;
  bucketKey: Buffer;
  /** `completed`: FL-1769, the run was recorded complete; nothing after that may report it failed. */
  progress: { result: CloudBackupRunResult; completed?: boolean };
  /** FL-1676: what the backup this claim stored holds; a later claim reads it from the backup's catalog. */
  summary?: CloudBackupRunSummary;
  /** FL-362: the accounts whose originals and profile images this run uploads; null: every account. */
  eligibleOwners: Set<string> | null;
  /** FL-362: the run holds an inventory; its walk is the inventory's kept originals. */
  decided: boolean;
};

/** FL-879: a restore drill as the API shows it. */
const mapDrill = (row: BackupRestoreReport): CloudBackupDrillDto => {
  const counts = row.counts as {
    library?: DrillOutcome['library'];
    restored?: DrillOutcome['restored'];
    checked?: number;
    matched?: number;
  };
  const report = row.report as { durationSeconds?: number; backup?: { createdAt?: string | null } } | null;
  const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
  return {
    id: row.id,
    target: row.target,
    trigger: row.trigger === 'scheduled' ? 'scheduled' : 'manual',
    startedAt: iso(row.startedAt)!,
    finishedAt: iso(row.finishedAt),
    result: row.result === 'passed' || row.result === 'failed' ? row.result : 'running',
    failedStep: (row.failedStep as DrillStep | null) ?? null,
    backupFrom: report?.backup?.createdAt ?? null,
    library: counts.library ?? null,
    restored: counts.restored ?? null,
    sampleSize: row.sampleSize,
    checked: counts.checked ?? 0,
    matched: counts.matched ?? 0,
    mismatches: (row.mismatches as DrillOutcome['mismatches']) ?? [],
    durationSeconds: report?.durationSeconds ?? null,
    keyFingerprint: row.keyFingerprint,
    signed: !!row.signature,
  };
};
