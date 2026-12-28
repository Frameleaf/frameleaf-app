import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { IEntityJob } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  ICLOUD_DEFAULT_MAX_STAGING_BYTES,
  ICLOUD_MAX_CONCURRENCY,
  ICloudAuthDto,
  ICloudBridgeStatsResponseDto,
  ICloudConnectionCreateDto,
  ICloudConnectionResponseDto,
  ICloudConnectionUpdateDto,
  ICloudConnectionsResponseDto,
  ICloudControlDto,
  ICloudIdentityReuseAuthorityDto,
  ICloudIdentityReuseAuthorityStatusDto,
  ICloudInventoryResponseDto,
  ICloudQueueItemActionResponseDto,
  ICloudQueueItemsQueryDto,
  ICloudQueueItemsResponseDto,
  ICloudReviewAcceptDto,
  ICloudReviewAcceptResponseDto,
  ICloudReviewPageResponseDto,
  ICloudReviewQueryDto,
  ICloudSyncActivityResponseDto,
} from 'src/dtos/icloud-sync.dto.js';
import {
  AssetType,
  FrameleafWorker,
  JobName,
  JobStatus,
  MediaOperationKind,
  MediaOperationStatus,
  NotificationLevel,
  Permission,
  QueueName,
} from 'src/enum.js';
import { isLockContention, retryLockContention } from 'src/queue/catalogue.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { editAuthorityReviewReason } from 'src/repositories/icloud-edit-authority.repository.js';
import { ICloudIdentityRepository } from 'src/repositories/icloud-identity.repository.js';
import { ICloudPeopleRepository } from 'src/repositories/icloud-people.repository.js';
import {
  COLLECTION_ALBUM,
  ICloudAuthAttempt,
  ICloudConnection,
  ICloudLibrary,
  ICloudResource,
  ICloudRunTrigger,
  ICloudSyncRepository,
  OPEN_RESOURCE_STATUSES,
  UNSUPPORTED_PAGE,
  isLatestAuth,
} from 'src/repositories/icloud-sync.repository.js';
import {
  ICloudPage,
  ICloudTransportError,
  ICloudTransportRepository,
  resolveBridgeIdleTimeoutMs,
} from 'src/repositories/icloud-transport.repository.js';
import { ICloudWeeklyRepository } from 'src/repositories/icloud-weekly.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MediaOperation,
  MediaOperationRepository,
  type MediaOperationWriteState,
} from 'src/repositories/media-operation.repository.js';
import { ICloudAlbumService } from 'src/services/icloud-album.service.js';
import { ICloudAuditService } from 'src/services/icloud-audit.service.js';
import { ICloudIdentityAdoptionService } from 'src/services/icloud-identity-adoption.service.js';
import { ICloudMetadataService } from 'src/services/icloud-metadata.service.js';
import { ICloudRelationsService } from 'src/services/icloud-relations.service.js';
import { type ICloudActiveTransfer, ICloudStagingService } from 'src/services/icloud-staging.service.js';
import { ICloudWeeklyService } from 'src/services/icloud-weekly.service.js';
import { LocalEffectsPendingError, MediaRecoveryService } from 'src/services/media-recovery.service.js';
import { PersonService } from 'src/services/person.service.js';
import { checkAccess } from 'src/utils/access.js';
import { executionDelay } from 'src/utils/execution-signal.js';
import {
  effectiveBandwidthConcurrencyCap,
  resolveGlobalBandwidthLimitBytesPerSec,
} from 'src/utils/icloud-bandwidth.js';
import { maskAppleAccount } from 'src/utils/icloud-identity.js';
import {
  type ICloudFaceCropRecord,
  type ICloudPersonRecord,
  parseICloudFaceCrop,
  parseICloudPerson,
} from 'src/utils/icloud-records.js';
import { evaluateICloudQuietHours, isValidIanaTimeZone, isValidIsoCalendarDate } from 'src/utils/icloud-schedule.js';
import { hasWeeklyAuthorityInput, isPrivateICloudOperation } from 'src/utils/icloud-weekly.js';
import { isActiveMediaOperation } from 'src/utils/media-operation.js';
import { noteServerStrain, serverStrainedSince } from 'src/utils/server-strain.js';
import { canonicalJson } from 'src/utils/studio-project.js';

/** How often an idle worker looks for queued runs. A control also nudges it through the job queue. */
const ICLOUD_TICK_MS = 15_000;
/** The claim on a run. Renewed after every step and by a heartbeat while a long transfer runs. */
export const ICLOUD_LEASE_MS = 10 * 60_000;
const ICLOUD_HEARTBEAT_MS = 60_000;
/** How long a run that is only waiting for backed-off items or staging space hands itself back for. */
export const ICLOUD_IDLE_WAIT_MS = 5 * 60_000;
/** The longest a run waits for the provider before its claim is taken again. */
const ICLOUD_MAX_WAIT_MS = 24 * 60 * 60_000;
/**
 * Idle waits in a row before a run that cannot move is reported (a day of five-minute waits): the
 * staging budget stays full, or every remaining item is stuck on its own back-off. Any step that
 * makes progress starts the count again.
 */
export const ICLOUD_MAX_IDLE_WAITS = 288;
/** How long a run waits while its owner is signing in again, without spending an attempt. */
export const ICLOUD_SIGN_IN_WAIT_MS = 30_000;
/** Far longer than any sign-in step lasts (the bridge gives Apple 90 seconds): one this old was cut off. */
export const ICLOUD_SIGN_IN_STALE_MS = 15 * 60_000;
/** Runs one worker process drives at once, so one large first import does not hold up the rest. */
const ICLOUD_PARALLEL_RUNS = 2;
/** Connections one account may keep, matching the design's Add connection limit. */
export const ICLOUD_MAX_CONNECTIONS = 20;
/**
 * FL-1724: while transfers keep finishing, progress counts and album/relation/metadata reconciliation
 * run at most this often instead of after every item; at 100 downloads at a time they would dominate.
 */
export const ICLOUD_RECORD_INTERVAL_MS = 5000;
/** How long a photo waits after losing a database lock before it is tried again. */
const ICLOUD_LOCK_RETRY_MS = 60_000;
/**
 * A run that has stayed on one piece of work this long says which, every heartbeat, until it moves. On 1.3.4 a run
 * kept its heartbeat for over two hours while doing nothing, and no line said what it was waiting for.
 */
export const ICLOUD_STALL_LOG_MS = 5 * 60_000;
/** How long a run steps aside after losing a database lock wait or a deadlock, before it carries on. */
export const ICLOUD_CONFLICT_WAIT_MS = 5000;

/**
 * The staging folder itself is unusable, the same for every photo until someone fixes it. A full disk is not
 * here: free space is judged against one photo's size, so one large video must not stop the rest.
 */
const STAGING_FOLDER_CODES = new Set(['staging_permissions_invalid', 'staging_overlaps_library', 'staging_symlink']);
/** Apple's answer about one photo (it is gone from iCloud): that photo's to settle, and proof Apple is answering. */
const ITEM_ANSWER_CODES = new Set(['resource_unavailable']);
/**
 * No answer at all: the bridge or Apple could not be reached. One of these is that photo's bad luck; only a run
 * of them, with no answer in between, is an outage. Every other failure (the account, throttling, a broken
 * session or configuration) is the same for every photo and stops or backs off the connection at once.
 */
const NO_ANSWER_CODES = new Set(['icloud_transport_failed', 'icloud_transport_timeout']);
/** Downloads left unanswered in a row, with no answer in between, before the bridge or Apple is taken to be down. */
export const ICLOUD_FAILED_DOWNLOADS_IN_A_ROW = 8;

/** Minimum concurrency floor for adaptive rate-limit step-down before escalating to full connection backoff. */
const ICLOUD_ADAPTIVE_CONCURRENCY_FLOOR = 4;
/** How long no new download starts after this server fell behind on media work, so it can catch up. */
export const ICLOUD_STRAIN_PAUSE_MS = 30_000;
/** How long the server must have kept up before more downloads run at once again. */
const ICLOUD_STRAIN_CLEAR_MS = 5 * 60_000;
/** Checks of a downloaded file that ran out of time: the server is too busy, not the file at fault. */
const STRAIN_REASONS = new Set(['validation_timeout', 'decode_timeout']);
/** How often an in-flight transfer renews its 30-minute resource lease. */
const ICLOUD_RESOURCE_RENEW_MS = 5 * 60_000;

/** The run's transfers in flight, keyed by resource. A transfer never rejects here; its error waits in `error`. */
type TransferPool = {
  running: Map<string, Promise<void>>;
  error?: { reason: unknown };
  /** Downloads that failed since one last worked. */
  failedInARow: number;
  /** A download worked since the connection's count of transport failures was last cleared. */
  downloaded: boolean;
  /** Adaptive concurrency cap after Apple rate-limits the pool or this server falls behind; undefined when unthrottled. */
  throttledConcurrency?: number;
  /** Brief admission pause timestamp after stepping down concurrency on a throttle response. */
  admitAfter: number;
  /** Successful downloads since the last adaptive step-down, used to ramp concurrency back up. */
  succeededSinceThrottle: number;
  /** Server strain up to this time has been acted on. */
  strainSeenAt: number;
  /** The counts as last read, and how long reading them took: a large library's are not read at every record. */
  counts?: { at: number; took: number; value: Record<string, number> };
  reconciledAt: number;
  /** When the albums were last found to match iCloud, and how long that took: a large library's are not reread at every step. */
  albumsMatched?: { at: number; took: number };
  /** The same for the relations between photos (FL-2472). */
  relationsMatched?: { at: number; took: number };
  /** The photo whose relations, and whose details, the run settled last: the next is looked for behind it (FL-2472). */
  relationsCursor?: { after?: string };
  detailsCursor?: { after?: string };
  /** The step before found nothing left to do on an answer kept from an earlier step: this one looks at everything. */
  lookAfresh?: boolean;
  /** When the run last recorded progress; a step's wait ends at the next record, not a fresh interval later. */
  recordedAt: number;
  /** What the run is doing now and since when: fixed words only, for the stall line. */
  stage: string;
  stageAt: number;
  /** Whether the bridge reported `editedLivePhotoPairing: true` during this run. */
  editedLivePhotoPairing?: boolean;
  /** Set once opt-in iCloud People name seeding has run during this sync run. */
  peopleSeeded?: boolean;
};

const at = (pool: TransferPool | undefined, stage: string) => {
  if (pool) {
    pool.stage = stage;
    pool.stageAt = Date.now();
  }
};

const AWAITING_AUTH_STATES = new Set(['awaiting-2fa', 'awaiting-device-approval', 'reauthentication-required']);
/** Apple locked the account. Every further sign-in fails and can keep it locked, so none is sent until it is unlocked. */
const ACCOUNT_LOCKED = 'account_locked';
/** Failures that are the account's to fix; the connection has already told its owner about them. */
const SIGN_IN_CODES = new Set([
  'two_factor_required',
  'device_approval_required',
  'reauthentication_required',
  ACCOUNT_LOCKED,
  'icloud_authenticating',
  'icloud_sign_in_required',
  'icloud_disconnected',
]);

/** A sign-in step that got no answer from Apple. */
const TRANSIENT_AUTH_CODES = new Set(['rate_limited', 'icloud_transport_failed', 'icloud_transport_timeout']);

type StepOutcome = 'more' | 'idle' | 'done';
/** A listing page to ask the bridge for, with the cursor and session the walk found for it. */
type ListingRequest = {
  /** `lookup` (FL-1893) asks about the records in `cursor`, which a finished listing did not see. */
  kind: 'libraries' | 'albums' | 'assets' | 'changes' | 'memberships' | 'lookup' | 'counts';
  scope: string;
  library?: ICloudLibrary;
  albumId?: string;
  cursor: unknown;
  session: string;
};
type ListingFetch = ListingRequest & {
  /** The decrypted session the page was asked with: a re-encrypted copy of the same session still matches. */
  sessionContent?: string;
  result: { response: ICloudPage; session: string } | { unsupported: true } | { error: unknown };
};
type Claim = { operation: MediaOperation; claimToken: string };

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** FL-1955: a bridge's library totals; null unless all three are whole numbers, zero or more. */
const libraryTotals = (counts: unknown) => {
  const value = asObject(counts);
  const totals = Object.fromEntries(
    (['photos', 'videos', 'hidden'] as const).flatMap((key) =>
      Number.isSafeInteger(value[key]) && (value[key] as number) >= 0 ? [[key, value[key] as number]] : [],
    ),
  );
  return Object.keys(totals).length === 3 ? totals : null;
};

const asIso = (value: unknown): string | null => {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const failureCode = (error: unknown) =>
  error instanceof ICloudTransportError ? error.code : 'icloud_operation_failed';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Our own failures are thrown as a snake_case code (`staging_disk_full`); anything else is somebody's message. */
const ownCode = (error: unknown) =>
  error instanceof Error && /^[a-z]+(_[a-z]+)+$/.test(error.message) ? error.message : undefined;

/** What kind of error it was, for a log line: never its message, which may quote a path or a value. */
const errorKind = (error: unknown) => {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  const code = (error as NodeJS.ErrnoException).code;
  return (
    ownCode(error) ?? (typeof code === 'string' && /^[\w-]{1,40}$/.test(code) ? `${error.name} ${code}` : error.name)
  );
};

/** The stable code for a connection that cannot run, translated by the client. */
export const connectionStateCode = (connection: Pick<ICloudConnection, 'state' | 'lastError'>, fallback?: string) => {
  switch (connection.state) {
    case 'awaiting-2fa': {
      return 'two_factor_required';
    }
    case 'awaiting-device-approval': {
      return 'device_approval_required';
    }
    case 'reauthentication-required': {
      return connection.lastError === ACCOUNT_LOCKED ? ACCOUNT_LOCKED : 'reauthentication_required';
    }
    case 'authenticating': {
      return 'icloud_authenticating';
    }
    case 'disconnected': {
      return 'icloud_disconnected';
    }
    case 'paused': {
      return 'icloud_sign_in_required';
    }
    default: {
      return connection.lastError ?? fallback ?? 'icloud_operation_failed';
    }
  }
};

const parseActiveTransfers = (value: unknown): ICloudActiveTransfer[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: ICloudActiveTransfer[] = [];
  for (const entry of value.slice(0, 5)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const raw = entry as Record<string, unknown>;
    if (
      (raw.fileName === null || typeof raw.fileName === 'string') &&
      typeof raw.bytesReceived === 'number' &&
      Number.isSafeInteger(raw.bytesReceived) &&
      raw.bytesReceived >= 0 &&
      typeof raw.expectedSize === 'number' &&
      Number.isSafeInteger(raw.expectedSize) &&
      raw.expectedSize >= 0 &&
      typeof raw.bytesPerSec === 'number' &&
      Number.isSafeInteger(raw.bytesPerSec) &&
      raw.bytesPerSec >= 0
    ) {
      const etaSeconds =
        typeof raw.etaSeconds === 'number' && Number.isSafeInteger(raw.etaSeconds) && raw.etaSeconds >= 0
          ? raw.etaSeconds
          : raw.bytesPerSec > 0 && raw.expectedSize > raw.bytesReceived
            ? Math.ceil((raw.expectedSize - raw.bytesReceived) / raw.bytesPerSec)
            : null;
      result.push({
        fileName: raw.fileName,
        bytesReceived: raw.bytesReceived,
        expectedSize: raw.expectedSize,
        bytesPerSec: raw.bytesPerSec,
        etaSeconds,
      });
    }
  }
  return result;
};

/** A run as the connection page shows it. The same row is what Activity shows. */
export const mapICloudRun = (operation: MediaOperation, liveTransfers?: ICloudActiveTransfer[]) => {
  const privateWeekly = isPrivateICloudOperation(operation);
  const status = operation.status as MediaOperationStatus;
  // One rule with Activity: a delayed queued run that has spent its automatic retry is retrying;
  // one that has not failed is waiting out the provider or its items' back-off.
  const queuedWithDelay = status === MediaOperationStatus.Queued && !!operation.retryAt;
  const retried = (operation.autoRetries ?? 0) > 0;
  const active = !privateWeekly && isActiveMediaOperation(status);
  const transfers = active
    ? liveTransfers && liveTransfers.length > 0
      ? liveTransfers
      : parseActiveTransfers(asObject(operation.result).activeTransfers)
    : [];
  const totalBytesPerSec = transfers.reduce((sum, item) => sum + item.bytesPerSec, 0);
  const totalRemainingBytes = transfers.reduce(
    (sum, item) => sum + Math.max(0, item.expectedSize - item.bytesReceived),
    0,
  );
  const etaSeconds =
    totalBytesPerSec > 0 && totalRemainingBytes > 0 ? Math.ceil(totalRemainingBytes / totalBytesPerSec) : null;
  return {
    id: operation.id,
    status,
    progress: privateWeekly ? 0 : Number(operation.progress ?? 0),
    processedUnits: privateWeekly ? 0 : Number(operation.processedUnits ?? 0),
    totalUnits:
      privateWeekly || operation.totalUnits === null || operation.totalUnits === undefined
        ? null
        : Number(operation.totalUnits),
    retrying: queuedWithDelay && retried,
    waiting: queuedWithDelay && !retried,
    pauseRequested: !!operation.pauseRequestedAt && status !== MediaOperationStatus.Paused,
    errorCode: privateWeekly ? null : operation.errorCode,
    startedAt: asIso(operation.startedAt),
    finishedAt: asIso(operation.finishedAt),
    createdAt: asIso(operation.createdAt) ?? new Date(0).toISOString(),
    ...(transfers.length > 0 && {
      activeTransfers: transfers,
      totalBytesPerSec,
      etaSeconds,
    }),
  };
};

/**
 * iCloud Photos connections and their runs (FL-68).
 *
 * A connection holds the owner's choices and an encrypted Apple session that is written and never
 * read back out. A run is a durable media operation (`icloud_sync`): the same row Activity and the
 * notifications panel show, with the same lease, pause, cancel and one automatic retry every
 * background operation gets. The connection's own tables are the run's checkpoints — inventory
 * cursors, leased resources and staged files — so any claim of the run carries on where the last
 * one stopped, and a repeated step never imports an item twice.
 *
 * Reconciliation never overwrites an original or deletes local media: an item deleted in iCloud
 * stays here and is listed for review, a copy is only repaired onto a new file, and a hidden iCloud
 * item arrives Locked through a lock record.
 */
@Injectable()
export class ICloudSyncService {
  private tickHandle?: ReturnType<typeof setInterval>;
  private readonly lanes = new Set<Promise<void>>();
  private stopping = false;
  private lastHousekeepingAt = 0;
  private readonly workerId = `icloud-${randomUUID()}`;

  constructor(
    private repository: ICloudSyncRepository,
    private transport: ICloudTransportRepository,
    private staging: ICloudStagingService,
    private recovery: MediaRecoveryService,
    private jobs: JobRepository,
    private cron: CronRepository,
    private albums: ICloudAlbumService,
    private relations: ICloudRelationsService,
    private access: AccessRepository,
    private metadata: ICloudMetadataService,
    private operations: MediaOperationRepository,
    private logger: LoggingRepository,
    private identities: ICloudIdentityRepository,
    private audits: ICloudAuditService,
    private adoption: ICloudIdentityAdoptionService,
    private weekly: ICloudWeeklyRepository,
    private weeklySchedule: ICloudWeeklyService,
    @Optional() private people?: ICloudPeopleRepository,
    @Optional() private persons?: PersonService,
  ) {
    this.logger.setContext(ICloudSyncService.name);
  }

  private async owned(auth: AuthDto, id: string): Promise<ICloudConnection> {
    if (!auth.session || auth.sharedLink || auth.apiKey) {
      throw new ForbiddenException('A signed-in web session is required');
    }
    const connection = await this.repository.get(id, auth.user.id);
    if (!connection) {
      throw new NotFoundException();
    }
    return connection;
  }

  /**
   * The iCloud page asks for its connections every few seconds while a sync runs, and counting a library of
   * hundreds of thousands takes seconds. A polled read reuses the last count for twenty times as long as it took
   * to make, a minute at most; a reply to something the person did always counts again.
   */
  private readonly polledCounts = new Map<string, { at: number; took: number; value: Record<string, number> }>();

  private async response(
    connection: ICloudConnection,
    polled = false,
    twoFactorPhones?: Array<{ id: number; maskedNumber: string; mode: 'sms' | 'voice' }>,
  ): Promise<ICloudConnectionResponseDto> {
    const run = await this.repository.latestOperation(connection.id, connection.ownerId);
    const kept = this.polledCounts.get(connection.id);
    let counts = polled && kept && Date.now() - kept.at < Math.min(kept.took * 20, 60_000) ? kept.value : undefined;
    if (!counts) {
      const started = Date.now();
      counts = await this.repository.counts(connection.id);
      this.polledCounts.set(connection.id, { at: Date.now(), took: Date.now() - started, value: counts });
    }
    const liveTransfers =
      run && isActiveMediaOperation(run.status as MediaOperationStatus)
        ? this.staging.activeTransfersFor?.(connection.id)
        : undefined;
    return {
      id: connection.id,
      label: connection.label,
      state: connection.state,
      authenticated: !!connection.encryptedSession,
      // FL-539: a connection saved before "Only when I ask" existed is checked by itself
      config: { ...connection.config, automatic: connection.config.automatic ?? true },
      lastError: connection.lastError,
      nextRunAt: this.nextRunAt(connection, run),
      counts: {
        ...counts,
        awaiting_auth: AWAITING_AUTH_STATES.has(connection.state) ? 1 : 0,
      },
      run: run ? mapICloudRun(run, liveTransfers) : null,
      identityReuseAuthority: await this.weekly.status(connection.id, connection.ownerId),
      ...(twoFactorPhones !== undefined && { twoFactorPhones }),
    };
  }

  /**
   * FL-518: connections are checked by the overnight run (and "Sync now"), not on an interval, so the
   * only time worth saying is a back-off the provider asked for.
   */
  private nextRunAt(connection: ICloudConnection, run: MediaOperation | undefined): string | null {
    // FL-539: "Only when I ask" is never checked by itself
    if (connection.state !== 'connected' || !connection.encryptedSession || !connection.config.automatic) {
      return null;
    }
    if (run && isActiveMediaOperation(run.status as MediaOperationStatus)) {
      return null;
    }
    const backoff = connection.nextRunAt ? new Date(connection.nextRunAt).getTime() : 0;
    return backoff > Date.now() ? new Date(backoff).toISOString() : null;
  }

  async list(auth: AuthDto): Promise<ICloudConnectionsResponseDto> {
    if (!auth.session) {
      throw new ForbiddenException();
    }
    const connections = await this.repository.list(auth.user.id);
    return {
      enabled: this.transport.enabled(),
      connections: await Promise.all(connections.map((row) => this.response(row, true))),
    };
  }

  /** Server-wide, for the administrator's warning before turning iCloud Photos off. */
  /** Admin bridge diagnostics (`GET /v1/stats` + `rcloneVersion`). Never exposes credentials or PII. */
  async bridgeStats(): Promise<ICloudBridgeStatsResponseDto> {
    const enabled = this.transport.enabled();
    if (!enabled) {
      return { enabled: false, available: false, stats: null };
    }
    try {
      const [rawStats, rawCaps] = await Promise.all([
        this.transport.stats(),
        this.transport.capabilities().catch(() => ({}) as Record<string, unknown>),
      ]);
      const readCounter = (key: string) => {
        const value = rawStats[key];
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
      };
      return {
        enabled: true,
        available: true,
        rcloneVersion: typeof rawCaps.rcloneVersion === 'string' ? rawCaps.rcloneVersion : null,
        stats: {
          activeDownloads: readCounter('activeDownloads'),
          completedDownloads: readCounter('completedDownloads'),
          abortedDownloads: readCounter('abortedDownloads'),
          bytesStreamed: readCounter('bytesStreamed'),
          urlRefreshes: readCounter('urlRefreshes'),
          urlCacheHits: readCounter('urlCacheHits'),
          urlCacheMisses: readCounter('urlCacheMisses'),
          upstreamReopens: readCounter('upstreamReopens'),
          rateLimits: readCounter('rateLimits'),
          uptimeSeconds: readCounter('uptimeSeconds'),
        },
      };
    } catch {
      return { enabled: true, available: false, stats: null };
    }
  }

  /** Paginated per-item queue/failure view for a connection, gated by private-unlock fence for hidden items. */
  async queueItems(auth: AuthDto, id: string, dto: ICloudQueueItemsQueryDto): Promise<ICloudQueueItemsResponseDto> {
    await this.owned(auth, id);
    const includePrivate = auth.session?.hasElevatedPermission === true;
    return this.repository.listQueueItems(id, auth.user.id, {
      status: dto.status,
      page: dto.page,
      size: dto.size,
      includePrivate,
    });
  }

  /** Re-queues one failed/unsupported/retrying item immediately and nudges the sync worker. */
  async retryQueueItem(auth: AuthDto, id: string, itemId: string): Promise<ICloudQueueItemActionResponseDto> {
    const connection = await this.owned(auth, id);
    const updated = await this.repository.retryQueueItem(
      id,
      auth.user.id,
      itemId,
      auth.session?.hasElevatedPermission === true,
    );
    if (!updated) {
      throw new NotFoundException('icloud_queue_item_not_found');
    }
    if (connection.state === 'connected' && connection.encryptedSession) {
      await this.queue(connection, 'manual').catch(() => {});
    }
    return { id: itemId, status: 'pending' };
  }

  /** Marks one failed/retrying/pending item skipped without rescanning the connection. */
  async skipQueueItem(auth: AuthDto, id: string, itemId: string): Promise<ICloudQueueItemActionResponseDto> {
    await this.owned(auth, id);
    const updated = await this.repository.skipQueueItem(
      id,
      auth.user.id,
      itemId,
      auth.session?.hasElevatedPermission === true,
      (item) => this.staging.cleanupPartial(item),
    );
    if (!updated) {
      throw new NotFoundException('icloud_queue_item_not_found');
    }
    return { id: itemId, status: 'unsupported' };
  }

  async activity(): Promise<ICloudSyncActivityResponseDto> {
    return { running: await this.repository.countActiveRuns() };
  }

  async setIdentityReuseAuthority(
    auth: AuthDto,
    id: string,
    dto: ICloudIdentityReuseAuthorityDto,
  ): Promise<ICloudIdentityReuseAuthorityStatusDto> {
    await this.owned(auth, id);
    return this.weekly.setAuthority(auth, id, dto);
  }

  async create(auth: AuthDto, dto: ICloudConnectionCreateDto): Promise<ICloudConnectionResponseDto> {
    if (!auth.session) {
      throw new ForbiddenException();
    }
    if (!this.transport.enabled()) {
      throw new BadRequestException('icloud_disabled');
    }
    await this.staging.root();
    this.checkLimits(dto.config);
    const created = await this.repository.create(auth.user.id, dto.label, dto.config, ICLOUD_MAX_CONNECTIONS);
    if (!created) {
      throw new BadRequestException('icloud_connection_limit');
    }
    return this.response(created);
  }

  private checkLimits(config: ICloudConnection['config']) {
    const limit = Number(process.env.FRAMELEAF_ICLOUD_MAX_STAGING_BYTES || ICLOUD_DEFAULT_MAX_STAGING_BYTES);
    const concurrency = Number(process.env.FRAMELEAF_ICLOUD_MAX_CONCURRENCY || ICLOUD_MAX_CONCURRENCY);
    if (
      !Number.isSafeInteger(limit) ||
      limit < config.stagingBytes ||
      !Number.isSafeInteger(concurrency) ||
      concurrency < config.concurrency
    ) {
      throw new BadRequestException('icloud_admin_limit_exceeded');
    }
    if (config.startDate && !isValidIsoCalendarDate(config.startDate)) {
      throw new BadRequestException('icloud_invalid_date_range');
    }
    if (config.endDate && !isValidIsoCalendarDate(config.endDate)) {
      throw new BadRequestException('icloud_invalid_date_range');
    }
    if (config.startDate && config.endDate && config.startDate > config.endDate) {
      throw new BadRequestException('icloud_invalid_date_range');
    }
    if (config.quietHours?.enabled && !isValidIanaTimeZone(config.quietHours.timezone)) {
      throw new BadRequestException('icloud_invalid_timezone');
    }
  }

  async update(auth: AuthDto, id: string, dto: ICloudConnectionUpdateDto): Promise<ICloudConnectionResponseDto> {
    const connection = await this.owned(auth, id);
    const merged = dto.config ? { ...connection.config, ...dto.config } : undefined;
    const config = merged && canonicalJson(merged) !== canonicalJson(connection.config) ? merged : undefined;
    if (config) {
      this.checkLimits(config);
    }
    await this.repository.update(id, auth.user.id, { ...dto, config });
    return this.response((await this.repository.get(id, auth.user.id))!);
  }

  /**
   * One explicit sign-in step: password, verification code, device approval or a session check.
   *
   * The Apple ID, password and code are used for this request only. The provider's session is
   * encrypted before it is stored and is never returned, logged or put into an error; the answer
   * is the connection's state, so the client knows which step to ask for next.
   */
  async authenticate(
    auth: AuthDto,
    id: string,
    { accountUnlocked, ...dto }: ICloudAuthDto,
    secure: boolean,
  ): Promise<ICloudConnectionResponseDto> {
    const before = await this.owned(auth, id);
    if (!secure) {
      throw new BadRequestException('icloud_requires_https');
    }
    // every action, not only a login: the others would clear the stored lock and let the next login through
    if (before.lastError === ACCOUNT_LOCKED && !accountUnlocked) {
      throw new BadRequestException(ACCOUNT_LOCKED);
    }
    const attempt = await this.repository.admitAuth(id, auth.user.id, dto.action);
    if (!attempt) {
      throw new BadRequestException('icloud_auth_rate_limited');
    }
    // where a step that changes nothing leaves the sign-in
    const standing = before.state === 'authenticating' ? 'reauthentication-required' : before.state;
    let twoFactorPhones: Array<{ id: number; maskedNumber: string; mode: 'sms' | 'voice' }> | undefined;
    try {
      // FL-2211: Apple is asked before the connection is locked; its answer is saved only if it still applies
      const asked = await this.repository.get(id, auth.user.id);
      if (!asked) {
        throw new Error('icloud_connection_not_found');
      }
      const isLogin = dto.action === 'login';
      const session = isLogin ? undefined : await this.transport.decodeSession(id, asked.encryptedSession);
      const result = await this.transport.authenticate(dto, session);
      twoFactorPhones = result.phoneNumbers;
      const encryptedSession = await this.transport.encodeSession(id, result.session);
      const superseded = await this.repository.withSession(id, auth.user.id, async (current, db) => {
        if (
          current.state === 'disconnected' ||
          current.lastError === ACCOUNT_LOCKED ||
          !isLatestAuth(current, attempt)
        ) {
          // the owner disconnected, Apple locked the account or a newer step began meanwhile, and that stands
          return { value: true };
        }
        const rejectedCode =
          (dto.action === 'two-factor' || dto.action === 'sms-verify') && result.state === 'awaiting-2fa';
        const fields = {
          lastError: rejectedCode ? 'two_factor_required' : null,
          nextRunAt: null,
          // FL-296: the account, masked, so the app can show which one a connection syncs
          ...(dto.action === 'login' && dto.appleId && { accountHint: maskAppleAccount(dto.appleId) }),
        };
        if (!isLogin && current.encryptedSession !== asked.encryptedSession) {
          // a newer session (a download's, or another sign-in's) is kept, and the step stands where it was
          return { value: false, state: current.state === 'authenticating' ? standing : current.state, fields };
        }
        if (isLogin) {
          // FL-1685: a listing left unfinished is resumed by the next run; a new sign-in may be another Apple
          // Account, so its listing starts again rather than carrying on from the last account's pages.
          await this.repository.forgetListing(id, db);
        }
        return { value: false, state: result.state, encryptedSession, fields };
      });
      if (superseded) {
        return this.response((await this.repository.get(id, auth.user.id))!);
      }
      const connection = await this.repository.get(id, auth.user.id);
      if (connection?.state === 'connected') {
        // Signing in is the owner asking for a sync; an unfinished run simply carries on.
        await this.queue(connection, 'authenticated').catch((error) =>
          this.logger.warn(`iCloud connection ${id}: run not queued after sign-in: ${message(error)}`),
        );
      }
    } catch (error) {
      if (error instanceof ICloudTransportError && TRANSIENT_AUTH_CODES.has(error.code)) {
        // The step never got an answer, so the sign-in stands where it was: a waiting code or approval is not
        // "connected", which is what the run back-off would make it.
        await this.repository.withSession(id, auth.user.id, (current) =>
          Promise.resolve(
            current.state === 'authenticating' && isLatestAuth(current, attempt)
              ? { value: undefined, state: standing, fields: { lastError: error.code } }
              : { value: undefined },
          ),
        );
      } else {
        await this.failure(id, auth.user.id, error, attempt);
      }
    }
    return this.response((await this.repository.get(id, auth.user.id))!, false, twoFactorPhones);
  }

  /**
   * The connection page's run controls. Each acts on the connection's one unfinished run, which is
   * the same durable operation Activity pauses, resumes and cancels; the answer is what its row says.
   */
  async control(auth: AuthDto, id: string, dto: ICloudControlDto): Promise<ICloudConnectionResponseDto> {
    const connection = await this.owned(auth, id);
    const active = await this.repository.latestOperation(id, auth.user.id, { activeOnly: true });
    switch (dto.action) {
      case 'pause': {
        if (!active) {
          throw new BadRequestException('icloud_no_active_run');
        }
        if (active.status !== MediaOperationStatus.Paused) {
          const paused = await this.operations.requestPause(active.id, auth.user.id, [MediaOperationKind.ICloudSync]);
          if (!paused) {
            throw new BadRequestException('icloud_run_not_pausable');
          }
        }
        break;
      }
      case 'resume': {
        if (active) {
          if (active.status === MediaOperationStatus.Paused || active.pauseRequestedAt) {
            await this.operations.resume(active.id, auth.user.id);
            this.nudge(id);
          }
        } else {
          // A connection the first release's Pause control left `paused`, session intact.
          await this.queue(connection, 'manual');
        }
        break;
      }
      case 'cancel': {
        if (!active) {
          throw new BadRequestException('icloud_no_active_run');
        }
        const cancelled = await this.operations.requestCancel(active.id, auth.user.id);
        if (cancelled?.status === MediaOperationStatus.Cancelled) {
          await this.repository.endRun(id, 'cancelled');
        }
        break;
      }
      case 'run': {
        await this.queue(connection, 'manual');
        break;
      }
      case 'retry': {
        const latest = await this.repository.latestOperation(id, auth.user.id);
        const retryOfId =
          latest && [MediaOperationStatus.Failed, MediaOperationStatus.Cancelled].includes(latest.status)
            ? latest.id
            : null;
        await this.queue(connection, 'retry', retryOfId);
        break;
      }
      case 'rescan': {
        await this.queue(connection, 'rescan');
        break;
      }
    }
    return this.response((await this.repository.get(id, auth.user.id))!);
  }

  /** Queue a run through the one locked path, turning a refusal into a stable code for the client. */
  private async queue(connection: ICloudConnection, trigger: ICloudRunTrigger, retryOfId: string | null = null) {
    if (await this.repository.ownerUploadsPaused(connection.ownerId)) {
      throw new BadRequestException('icloud_uploads_paused');
    }
    const queued = await this.repository.queueOperation(connection.id, connection.ownerId, { trigger, retryOfId });
    switch (queued.outcome) {
      case 'created':
      case 'existing': {
        this.nudge(connection.id);
        return queued.operation;
      }
      case 'busy': {
        throw new BadRequestException('icloud_run_active');
      }
      case 'not-ready': {
        throw new BadRequestException('icloud_sign_in_required');
      }
      case 'not-due': {
        return;
      }
      default: {
        throw new NotFoundException();
      }
    }
  }

  /** Wake a worker now instead of at its next tick. Losing the nudge only costs the tick delay. */
  private nudge(id: string) {
    void this.jobs.queue({ name: JobName.ICloudSync, data: { id } }).catch(() => {});
  }

  /**
   * Disconnect: stop the run, forget the Apple session and stop scheduling. Imported photos stay.
   */
  async disconnect(auth: AuthDto, id: string): Promise<void> {
    await this.owned(auth, id);
    // Disconnected first, under the connection's lock: `queueOperation` takes the same lock and
    // refuses a disconnected connection, so no run can be queued after this. The run read next is
    // then the last one there will be.
    await this.repository.disconnect(id, auth.user.id);
    const active = await this.repository.latestOperation(id, auth.user.id, { activeOnly: true });
    if (active) {
      const cancelled = await this.operations.requestCancel(active.id, auth.user.id);
      if (cancelled?.status === MediaOperationStatus.Cancelled) {
        await this.repository.endRun(id, 'cancelled');
      }
    }
  }

  /**
   * Remove a disconnected (or never signed-in) connection and everything it recorded about the source. Photos it
   * imported are ordinary assets in the owner's library and are not touched.
   */
  async remove(auth: AuthDto, id: string): Promise<void> {
    await this.owned(auth, id);
    const result = await this.repository.remove(id, auth.user.id, async (resources: ICloudResource[]) => {
      for (const resource of resources) {
        await this.staging.cleanup(resource);
      }
    });
    switch (result) {
      case 'removed': {
        return;
      }
      case 'still-connected': {
        throw new BadRequestException('icloud_disconnect_first');
      }
      case 'busy': {
        throw new BadRequestException('icloud_run_active');
      }
      case 'in-flight': {
        throw new BadRequestException('icloud_remove_in_flight');
      }
      default: {
        throw new NotFoundException();
      }
    }
  }

  async inventory(auth: AuthDto, id: string): Promise<ICloudInventoryResponseDto> {
    await this.owned(auth, id);
    const inventory = await this.repository.inventory(id);
    const receipts = await this.repository.receipts(id, auth.user.id);
    const allowed = await checkAccess(this.access, {
      auth,
      permission: Permission.AssetRead,
      ids: receipts.map(({ assetId }) => assetId),
    });
    const review = await this.repository.reviewItems(id, auth.user.id, auth.session?.hasElevatedPermission === true);
    return {
      libraries: inventory.libraries.map(({ id, fields }) => ({
        id,
        name: fields.zoneID.zoneName,
        area: fields.area === 'shared' ? ('shared' as const) : ('private' as const),
        supported: true,
      })),
      albums: inventory.albums.map(({ shared, ...album }) => ({ ...album, ...(shared && { shared }) })),
      recent: receipts.filter(({ assetId }) => allowed.has(assetId)),
      review,
      complete: !!(await this.repository.checkpoint(id, 'inventory-complete').then((result) => result?.complete)),
    };
  }

  /** One page of the photos waiting for review. Private ones only for an unlocked session. */
  async reviewPage(auth: AuthDto, id: string, dto: ICloudReviewQueryDto): Promise<ICloudReviewPageResponseDto> {
    await this.owned(auth, id);
    return this.repository.reviewPage(id, auth.user.id, auth.session?.hasElevatedPermission === true, dto);
  }

  /** Settle chosen photos, or every one in view. Never deletes; a photo that needs its file again rejoins a run. */
  async acceptReview(auth: AuthDto, id: string, dto: ICloudReviewAcceptDto): Promise<ICloudReviewAcceptResponseDto> {
    const connection = await this.owned(auth, id);
    const result = await this.repository.acceptReview(
      id,
      auth.user.id,
      auth.session?.hasElevatedPermission === true,
      dto,
    );
    if (result.requeued > 0) {
      // A run already going picks them up; otherwise the next one does.
      await this.queue(connection, 'manual').catch((error) =>
        this.logger.warn(`iCloud connection ${id}: no run queued after review: ${message(error)}`),
      );
    }
    return result;
  }

  /* ------------------------------------------------------------------ */
  /* Schedule and worker                                                 */
  /* ------------------------------------------------------------------ */

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Api, FrameleafWorker.Microservices] })
  onConfigInit({ newConfig }: ArgOf<'ConfigInit'>): void {
    this.transport.setSwitchedOn(newConfig.icloud.enabled);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Api, FrameleafWorker.Microservices], server: true })
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>): void {
    this.transport.setSwitchedOn(newConfig.icloud.enabled);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    this.stopping = false;
    // The worker runs even when the connector is switched off, so a queued run ends honestly.
    this.tickHandle ??= setInterval(() => this.tick(), ICLOUD_TICK_MS);
    // Always registered: the administrator can turn iCloud Photos on without a restart.
    await this.schedule().catch((error) => this.logger.warn(`iCloud schedule failed: ${message(error)}`));
    this.cron.create({
      name: 'icloud-sync',
      expression: '*/5 * * * *',
      onTick: () => {
        void this.schedule().catch(() => {});
      },
    });
    this.tick();
  }

  /** Stop taking runs. A run in hand keeps its claim; when the lease lapses the next worker resumes it. */
  @OnEvent({ name: 'AppShutdown' })
  async onShutdown(): Promise<void> {
    this.stopping = true;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = undefined;
    }
    await Promise.allSettled(this.lanes);
  }

  /**
   * FL-518: ordinary checks run only in the overnight "Bring in new iCloud photos" step; this
   * schedule keeps the weekly identity audits and nudges the worker.
   */
  private async schedule(): Promise<void> {
    if (!this.transport.enabled()) {
      return;
    }
    await this.weeklySchedule.schedule();
    this.tick();
  }

  /** The job queue only nudges the worker now; the run itself is the durable media operation. */
  @OnJob({ name: JobName.ICloudSync, queue: QueueName.BackgroundTask })
  handleSync(): Promise<JobStatus> {
    this.tick();
    return Promise.resolve(JobStatus.Success);
  }

  /** Keep up to `ICLOUD_PARALLEL_RUNS` lanes draining the queue. Never overlaps itself beyond that. */
  tick(): void {
    while (!this.stopping && this.lanes.size < ICLOUD_PARALLEL_RUNS) {
      const lane: Promise<void> = this.drain()
        .catch((error) => this.logger.warn(`iCloud sync worker failed: ${message(error)}`))
        .finally(() => {
          this.lanes.delete(lane);
        });
      this.lanes.add(lane);
    }
  }

  /**
   * Claim and drive runs until none is waiting. Lapsed claims are not recovered here: the one media
   * operation sweep returns them to the queue, or gives them their automatic retry, for every kind.
   */
  async drain(): Promise<void> {
    const now = Date.now();
    if (this.lastHousekeepingAt === 0 || now - this.lastHousekeepingAt >= 60_000) {
      this.lastHousekeepingAt = now;
      await this.audits.housekeeping();
    }
    while (!this.stopping) {
      const claim = await this.operations.claimNext({
        kinds: [MediaOperationKind.ICloudSync],
        workerId: this.workerId,
        leaseMs: ICLOUD_LEASE_MS,
      });
      if (!claim) {
        return;
      }
      try {
        await this.run(claim.operation, claim.claimToken);
      } catch (error) {
        this.logger.error(`iCloud sync run ${claim.operation.id} failed: ${message(error)}`);
        await this.fail(claim, 'icloud_operation_failed');
      }
    }
  }

  /**
   * Drive one claimed run: a step at a time — one inventory page, a few transfers, a reconciliation
   * batch — recording real counts after each, until the connection has nothing left to do.
   *
   * Between steps the row decides: a cancel ends the run, a pause hands it back, a lost claim stops
   * this worker writing. A provider back-off or items waiting on their own back-off hand the run
   * back with a delay, without spending an attempt. A failure goes through the one automatic retry
   * every operation gets; on that retry a connection stopped by an operational error is opened again
   * once, so the retry is a real second attempt. A connection that needs its account (a new code,
   * device approval, a password) fails the run with that reason; the connection has told its owner.
   */
  async run(operation: MediaOperation, claimToken: string): Promise<void> {
    if (await this.audits.isAuditOperation(operation)) {
      await this.audits.run(operation, claimToken);
      return;
    }
    if (
      operation.snapshot.task === 'identity-audit' &&
      !hasWeeklyAuthorityInput(operation.snapshot) &&
      (operation.snapshot.purpose === undefined || operation.snapshot.purpose === 'manual-session')
    ) {
      await this.audits.run(operation, claimToken);
      return;
    }
    if (
      Object.hasOwn(operation.snapshot, 'task') ||
      Object.hasOwn(operation.snapshot, 'purpose') ||
      hasWeeklyAuthorityInput(operation.snapshot)
    ) {
      await this.operations.fail(
        operation.id,
        claimToken,
        { error: 'Invalid iCloud task', errorCode: 'icloud_snapshot_invalid' },
        { retry: false },
      );
      return;
    }
    const claim: Claim = { operation, claimToken };
    const { id, ownerId } = operation;
    const snapshot = asObject(operation.snapshot);
    const recordedIdle = Number(asObject(operation.result).idleWaits ?? 0);
    let idleWaits = Number.isSafeInteger(recordedIdle) && recordedIdle > 0 ? recordedIdle : 0;
    const connectionId = typeof snapshot.connectionId === 'string' ? snapshot.connectionId : undefined;
    if (!connectionId) {
      await this.fail(claim, 'icloud_snapshot_invalid');
      return;
    }

    let connection = await this.repository.get(connectionId, ownerId);
    if (!connection || connection.lastError === 'owner_removed') {
      await this.fail(claim, 'icloud_connection_unavailable');
      return;
    }
    if (!this.transport.enabled()) {
      await this.settle(claim, connectionId, 'icloud_disabled');
      return;
    }
    if (await this.repository.ownerUploadsPaused(ownerId)) {
      // FL-538: nothing new is imported while an administrator has paused this account's uploads
      await this.settle(claim, connectionId, 'icloud_uploads_paused');
      return;
    }
    if (connection.state === 'authenticating') {
      if (!(await this.repository.expireStaleSignIn(connectionId, ownerId, ICLOUD_SIGN_IN_STALE_MS))) {
        // The owner is signing in again right now; the answer decides, not this claim.
        await this.wait(claim, connectionId, ICLOUD_SIGN_IN_WAIT_MS, idleWaits);
        return;
      }
      // The server stopped during that sign-in step: the owner is asked to sign in again, below.
      connection = (await this.repository.get(connectionId, ownerId)) ?? connection;
    }
    if (connection.state === 'error' && (operation.autoRetries ?? 0) > 0 && connection.encryptedSession) {
      await this.repository.update(connectionId, ownerId, { state: 'connected', lastError: null });
      connection = (await this.repository.get(connectionId, ownerId)) ?? connection;
    }
    if (connection.state !== 'connected') {
      await this.settle(claim, connectionId, connectionStateCode(connection));
      return;
    }

    const started = await this.operations.reportProgress(id, claimToken, {
      status: MediaOperationStatus.Rendering,
      processedUnits: Number(operation.processedUnits ?? 0),
      totalUnits:
        operation.totalUnits === null || operation.totalUnits === undefined ? null : Number(operation.totalUnits),
      progress: Number(operation.progress ?? 0),
    });
    if (!started) {
      // Cancelled between the claim and here, or the claim is already gone.
      await this.acknowledgeCancel(claim, connectionId);
      return;
    }

    await this.repository.startRun(connection);
    if (snapshot.trigger === 'schedule') {
      const authTimestamp = connection.authRetryAt
        ? new Date(connection.authRetryAt).getTime() - 15 * 60_000
        : connection.createdAt
          ? new Date(connection.createdAt).getTime()
          : undefined;
      const ageDays = authTimestamp ? Math.floor((Date.now() - authTimestamp) / 86_400_000) : 0;
      if (ageDays >= 50) {
        await this.repository
          .notify(
            ownerId,
            NotificationLevel.Warning,
            'iCloud Photos session expiring soon',
            `The Apple session for “${connection.label}” is ${ageDays} days old and may soon require verification. Open Utilities › iCloud Photos to keep automatic syncs running.`,
            {
              template: {
                version: 1,
                key: 'icloud-session-expiring',
                args: { label: connection.label, days: ageDays },
              },
              dedupeHours: 24 * 7,
              // the text counts the days, so it is new every day
              dedupeKey: `icloud-session-expiring:${connection.id}`,
            },
          )
          .catch(() => {});
      }
    }
    if (
      typeof this.repository.listAbandonedPartials === 'function' &&
      typeof this.repository.releaseAbandonedPartial === 'function' &&
      typeof this.staging.cleanupPartial === 'function'
    ) {
      // page past the ones that keep a complete file: those stay listed and must not hide the rest
      let after: string | undefined;
      do {
        const abandoned = await this.repository.listAbandonedPartials(connection.id, after);
        for (const item of abandoned) {
          await this.repository.releaseAbandonedPartial(item, () => this.staging.cleanupPartial(item));
        }
        // the heartbeat below has not started yet, and many pages can outlast the claim
        if (abandoned.length > 0) {
          await this.operations.heartbeat(id, claimToken, ICLOUD_LEASE_MS);
        }
        after = abandoned.at(-1)?.id;
      } while (after);
    }
    // FL-1724: transfers overlap steps, so every way out of the run waits for them first.
    const pool: TransferPool = {
      running: new Map(),
      reconciledAt: 0,
      recordedAt: 0,
      failedInARow: 0,
      downloaded: false,
      admitAfter: 0,
      succeededSinceThrottle: 0,
      // a server already behind when the run starts is slowed down for from its first download
      strainSeenAt: Date.now() - ICLOUD_STRAIN_CLEAR_MS,
      stage: 'starting',
      stageAt: Date.now(),
    };
    const heartbeat = setInterval(() => {
      const stuck = Date.now() - pool.stageAt;
      if (stuck >= ICLOUD_STALL_LOG_MS) {
        this.logger.warn(
          `iCloud sync run ${id}: no progress for ${Math.round(stuck / 60_000)} min while ${pool.stage} (${pool.running.size} downloads in flight)`,
        );
      }
      // FL-1662: a heartbeat that did not renew the lease is the trace a later lapse needs.
      void this.operations
        .heartbeat(id, claimToken, ICLOUD_LEASE_MS)
        .then((renewed) => {
          if (!renewed) {
            this.logger.warn(`iCloud sync run ${id}: heartbeat found no live claim, lease not renewed`);
          }
        })
        .catch((error) =>
          this.logger.warn(`iCloud sync run ${id}: heartbeat failed, lease not renewed: ${message(error)}`),
        );
    }, ICLOUD_HEARTBEAT_MS);
    const drain = async () => {
      at(pool, 'waiting for downloads in flight to stop');
      await Promise.all(pool.running.values());
    };
    let trigger = snapshot.trigger;
    try {
      for (;;) {
        if (this.stopping) {
          // Keep the claim; the lease lapsing hands the run to the next worker at these checkpoints.
          return;
        }
        at(pool, 'reading the connection');
        const current = await this.repository.get(connectionId, ownerId);
        if (current?.state === 'authenticating') {
          await drain();
          await this.wait(claim, connectionId, ICLOUD_SIGN_IN_WAIT_MS, idleWaits);
          return;
        }
        if (!current || current.state !== 'connected') {
          await drain();
          await this.settle(
            claim,
            connectionId,
            current ? connectionStateCode(current) : 'icloud_connection_unavailable',
          );
          return;
        }
        if (trigger === 'schedule' || trigger === 'overnight') {
          const quiet = evaluateICloudQuietHours(current.config);
          if (quiet.paused) {
            const beforeDrainOp = await this.repository.latestOperation(connectionId, ownerId, { activeOnly: true });
            const beforeDrainTrigger = asObject(beforeDrainOp?.snapshot).trigger ?? trigger;
            if (beforeDrainTrigger !== 'schedule' && beforeDrainTrigger !== 'overnight') {
              trigger = beforeDrainTrigger;
            } else {
              await drain();
              const refreshed = (await this.repository.get(connectionId, ownerId)) ?? current;
              const latestOp = await this.repository.latestOperation(connectionId, ownerId, { activeOnly: true });
              const latestTrigger = asObject(latestOp?.snapshot).trigger ?? trigger;
              trigger = latestTrigger;
              if (latestTrigger === 'schedule' || latestTrigger === 'overnight') {
                const afterDrain = evaluateICloudQuietHours(refreshed.config);
                if (afterDrain.paused) {
                  await this.wait(claim, connectionId, afterDrain.resumeAfterMs ?? ICLOUD_IDLE_WAIT_MS, idleWaits);
                  return;
                }
              }
            }
          }
        }

        let outcome: StepOutcome;
        try {
          outcome = await this.step(current, claim, pool);
        } catch (error) {
          const code = failureCode(error);
          // said before the wait for downloads below, which lasts as long as the slowest of them
          this.logger.warn(`iCloud sync run ${id}: step stopped: ${code} (${errorKind(error)}) while ${pool.stage}`);
          if (isLockContention(error)) {
            // Another transaction held a row past the pool's lock timeout, or PostgreSQL broke a deadlock. Nothing
            // was written and nothing is wrong with the account. The downloads in flight carry on and the step is
            // tried again: stopping here used to wait for every one of them to finish, hours for a long video,
            // and then left a 350,000 photo sync waiting for someone to press Retry.
            noteServerStrain();
            // ponytail: no limit on these retries; each one is logged. Count them if a conflict ever turns out to last.
            await executionDelay(ICLOUD_CONFLICT_WAIT_MS);
            outcome = 'more';
          } else {
            await drain();
            await this.transportRecovered(connectionId, pool);
            await this.failure(connectionId, ownerId, error);
            const after = await this.repository.get(connectionId, ownerId);
            if (after?.state === 'connected') {
              // A rate limit, a timeout or a reset change token: wait out the connection's back-off.
              const until = after.nextRunAt ? new Date(after.nextRunAt).getTime() - Date.now() : ICLOUD_IDLE_WAIT_MS;
              await this.wait(claim, connectionId, until, idleWaits);
              return;
            }
            await this.settle(claim, connectionId, after ? connectionStateCode(after, code) : code);
            return;
          }
        }

        if (outcome === 'idle') {
          idleWaits += 1;
          if (idleWaits > ICLOUD_MAX_IDLE_WAITS) {
            await this.settle(claim, connectionId, 'icloud_sync_stalled');
            return;
          }
          await this.wait(claim, connectionId, ICLOUD_IDLE_WAIT_MS, idleWaits);
          return;
        }

        idleWaits = 0;
        // ponytail: a cancel or pause is noticed within the record interval rather than after the next item
        if (outcome === 'more' && Date.now() - pool.recordedAt < ICLOUD_RECORD_INTERVAL_MS) {
          continue;
        }
        pool.recordedAt = Date.now();
        at(pool, 'recording progress');
        await this.transportRecovered(connectionId, pool);
        const written = await this.record(
          claim,
          connectionId,
          outcome === 'done' ? 'complete' : 'syncing',
          0,
          true,
          // the last record of a run always reads fresh counts
          outcome === 'done' ? undefined : pool,
        );
        if (
          !written ||
          written.status === MediaOperationStatus.Cancelling ||
          written.cancelRequestedAt ||
          written.pauseRequestedAt
        ) {
          await drain();
        }
        if (!(await this.proceed(claim, connectionId, written))) {
          return;
        }
        if (outcome === 'more') {
          continue;
        }

        await this.repository.completeRun(current);
        if (
          (await this.operations.beginValidation(id, claimToken)) &&
          (await this.operations.complete(id, claimToken, { resultAssetId: null }))
        ) {
          this.logger.log(`iCloud sync run ${id} finished`);
          // A sign-in that cleared the listing just before this run finished found it still active and queued
          // nothing; the listing is gone, so the new account gets its run now (the sign-in's own queue covers later).
          if (!(await this.repository.checkpoint(connectionId, 'inventory-complete'))?.complete) {
            await this.queue(current, 'authenticated').catch((error) =>
              this.logger.warn(`iCloud connection ${connectionId}: run not queued after sign-in: ${message(error)}`),
            );
          }
          return;
        }
        await this.acknowledgeCancel(claim, connectionId);
        return;
      }
    } finally {
      clearInterval(heartbeat);
      // None is left running behind a stopped run.
      await drain();
    }
  }

  /** Downloads this run may have in flight: the connection's setting, or less while slowed down or bandwidth-capped. */
  private downloadCap({ config }: ICloudConnection, pool: TransferPool): number {
    const base = Math.min(config.concurrency, pool.throttledConcurrency ?? config.concurrency);
    const effectiveMbps = evaluateICloudQuietHours(config).effectiveBandwidthMbps;
    const scopedBytesPerSec =
      typeof effectiveMbps === 'number' && effectiveMbps > 0 ? Math.floor((effectiveMbps * 1_000_000) / 8) : undefined;
    const globalBytesPerSec = resolveGlobalBandwidthLimitBytesPerSec();
    const effectiveBytesPerSec =
      globalBytesPerSec !== undefined && scopedBytesPerSec !== undefined
        ? Math.min(globalBytesPerSec, scopedBytesPerSec)
        : (globalBytesPerSec ?? scopedBytesPerSec);
    return effectiveBandwidthConcurrencyCap(effectiveBytesPerSec, base, resolveBridgeIdleTimeoutMs());
  }

  /** Halves the downloads at once, down to `floor`, and starts no new one for `pauseMs`. */
  private slowDown(connection: ICloudConnection, pool: TransferPool, floor: number, pauseMs: number, why: string) {
    const from = this.downloadCap(connection, pool);
    const to = Math.max(floor, Math.floor(from / 2));
    pool.throttledConcurrency = to;
    pool.succeededSinceThrottle = 0;
    pool.admitAfter = Date.now() + pauseMs;
    this.logger.warn(`iCloud connection ${connection.id}: ${why}; downloads at once reduced from ${from} to ${to}`);
  }

  /**
   * One unit of work. Every part of it is safe to repeat: leases, checkpoints and receipts decide.
   *
   * FL-1724: transfers are a rolling pool, not a batch. The step tops it up to the connection's
   * concurrency and, once the inventory is listed, waits only for the first transfer to finish (or the
   * record interval, whichever comes first), so one large video never holds the other slots idle. While the inventory is still being listed it
   * does not wait at all: the next page is the step's work.
   */
  private async step(connection: ICloudConnection, claim: Claim, pool: TransferPool): Promise<StepOutcome> {
    const { id } = connection;
    at(pool, 'reading the listing checkpoint');
    // Listing takes the connection's session lock: once the inventory is complete, asking again would wait behind
    // a slow download and stall the whole run. The checkpoint is read without the lock; run start, a sign-in and
    // a settings change all clear it, so a new account or new settings are listed again.
    const listed = await this.repository.checkpoint(id, 'inventory-complete').then((result) => !!result?.complete);
    const inventoryComplete = listed || (await this.enumerate(connection, pool));
    let claimed = 0;
    if (serverStrainedSince(pool.strainSeenAt) && Date.now() >= pool.admitAfter) {
      // Downloads in flight carry on (owner 2026-12-05); only new ones wait. At one at a time the pause still applies.
      this.slowDown(connection, pool, 1, ICLOUD_STRAIN_PAUSE_MS, 'the server is behind on media work');
      // what the downloads already running cause meanwhile belongs to this slowdown, not the next
      pool.strainSeenAt = pool.admitAfter;
    }
    const targetConcurrency = this.downloadCap(connection, pool);
    const launch = (resource: ICloudResource) => {
      claimed++;
      // Owner 2026-12-05: an item that is still being worked on is never taken away. Its claim was renewed only
      // while bytes arrived, so a large video lost it during the checks and the copy that follow, was refused at
      // the commit, and started again on the next run.
      // ponytail: renewed for as long as the transfer runs, with no ceiling; a transfer that never
      // ends keeps its item and one download slot until the server restarts. Cap it if one is ever seen.
      const renewing = setInterval(
        () => void this.repository.renew(resource).catch(() => {}),
        ICLOUD_RESOURCE_RENEW_MS,
      );
      const running: Promise<void> = this.transfer(connection, resource, claim, pool)
        .catch((error: unknown) => {
          const code = error instanceof ICloudTransportError ? error.code : undefined;
          if (code === 'icloud_cancelled') {
            // our own abort (a pause, a sign-in, a lost lease): it says nothing about the photo or the bridge
            return;
          }
          if (code && ITEM_ANSWER_CODES.has(code)) {
            pool.failedInARow = 0;
            return;
          }
          if (code === 'rate_limited') {
            if (Date.now() < pool.admitAfter) {
              // Already stepped down concurrency for this in-flight burst; let the wave settle.
              return;
            }
            if (this.downloadCap(connection, pool) > ICLOUD_ADAPTIVE_CONCURRENCY_FLOOR) {
              const retryAfterSeconds = error instanceof ICloudTransportError ? error.retryAfterSeconds : undefined;
              const pauseMs =
                retryAfterSeconds !== undefined
                  ? Math.max(ICLOUD_RECORD_INTERVAL_MS, Math.min(retryAfterSeconds * 1000, 60_000))
                  : ICLOUD_RECORD_INTERVAL_MS;
              this.slowDown(connection, pool, ICLOUD_ADAPTIVE_CONCURRENCY_FLOOR, pauseMs, 'Apple asked to slow down');
              return;
            }
          }
          if (code && NO_ANSWER_CODES.has(code) && ++pool.failedInARow < ICLOUD_FAILED_DOWNLOADS_IN_A_ROW) {
            return;
          }
          pool.error ??= { reason: error };
        })
        // an item claimed again while its first transfer still runs must not have its entry removed by that one
        .finally(() => {
          clearInterval(renewing);
          if (pool.running.get(resource.id) === running) {
            pool.running.delete(resource.id);
          }
        });
      pool.running.set(resource.id, running);
    };

    const admissionPaused = Date.now() < pool.admitAfter;
    const needed = !pool.error && !admissionPaused ? Math.max(0, targetConcurrency - pool.running.size) : 0;
    if (needed > 0 && typeof this.repository.claimBatch === 'function') {
      at(pool, 'claiming downloads');
      const batch = await this.repository.claimBatch(id, connection.config.stagingBytes, needed);
      for (const resource of batch) {
        launch(resource);
      }
    } else if (needed > 0) {
      // Fallback for unit-test mocks that only stub single-item `claim()`.
      const admitUntil = Date.now() + ICLOUD_RECORD_INTERVAL_MS;
      while (
        !pool.error &&
        claimed < targetConcurrency &&
        pool.running.size < targetConcurrency &&
        (claimed === 0 || Date.now() < admitUntil)
      ) {
        at(pool, 'claiming a download');
        const resource = await this.repository.claim(id, connection.config.stagingBytes);
        if (!resource) {
          break;
        }
        launch(resource);
      }
    }
    // FL-1870: a step that found every slot busy claims nothing, and by the time its wait ends the slots may all
    // be free again (always, at one download at a time). That is work done, not an idle step: answering "idle"
    // here parked the run for the idle wait after every single item.
    const awaited = inventoryComplete && (pool.running.size > 0 || Date.now() < pool.admitAfter);
    if (awaited) {
      // ...or the record interval passes: a long download holding every slot must not freeze progress, nor
      // keep a cancel or a pause from being noticed
      const untilRecord = Math.max(0, pool.recordedAt + ICLOUD_RECORD_INTERVAL_MS - Date.now());
      const untilAdmit = Math.max(0, pool.admitAfter - Date.now());
      const waitMs = pool.running.size > 0 ? untilRecord : Math.min(untilRecord, untilAdmit);
      let timer: ReturnType<typeof setTimeout> | undefined;
      at(pool, 'waiting for a download');
      await Promise.race([
        ...pool.running.values(),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs))),
      ]);
      clearTimeout(timer);
    }
    if (pool.error) {
      const { reason } = pool.error;
      pool.error = undefined;
      throw reason;
    }
    const now = Date.now();
    if (
      pool.running.size > 0 &&
      (now - pool.reconciledAt < ICLOUD_RECORD_INTERVAL_MS ||
        (now - pool.recordedAt >= ICLOUD_RECORD_INTERVAL_MS &&
          (pool.recordedAt === 0 || now - pool.reconciledAt < ICLOUD_RECORD_INTERVAL_MS * 2)))
    ) {
      return 'more';
    }
    pool.reconciledAt = Date.now();
    at(pool, 'reconciling albums, edits and details');
    const afresh = pool.lookAfresh === true;
    pool.lookAfresh = false;
    const albumsComplete =
      inventoryComplete &&
      (await this.matched(pool, 'albumsMatched', afresh, () => this.albums.reconcile(id, connection.ownerId)));
    const relationsComplete =
      albumsComplete &&
      (await this.matched(pool, 'relationsMatched', afresh, () =>
        this.photoByPhoto(pool, () => this.relations.reconcile(id, connection.ownerId, (pool.relationsCursor ??= {}))),
      ));
    const metadataComplete =
      !!relationsComplete &&
      (await this.photoByPhoto(pool, () =>
        this.metadata.reconcile(id, connection.ownerId, (pool.detailsCursor ??= {})),
      ));
    if (metadataComplete && connection.config.importPeopleNames === true && !pool.peopleSeeded) {
      pool.peopleSeeded = true;
      await this.seedPeopleNamesForConnection(connection);
    }
    if (
      claimed > 0 ||
      awaited ||
      pool.running.size > 0 ||
      !inventoryComplete ||
      !albumsComplete ||
      !relationsComplete ||
      !metadataComplete
    ) {
      return 'more';
    }
    if (albumsComplete === 'kept' || relationsComplete === 'kept') {
      // a run never ends on an old answer
      pool.lookAfresh = true;
      return 'more';
    }
    return (await this.repository.hasPending(id)) ? 'idle' : 'done';
  }

  /**
   * Looking through every album of a large library, or every relation, takes seconds even with nothing to change. One
   * that found everything matching is kept for twenty times as long as it took (a minute at most) while the run has
   * other work, so a new photo can reach its album or its pair that much later. `afresh` looks whatever was kept.
   */
  private async matched(
    pool: TransferPool,
    key: 'albumsMatched' | 'relationsMatched',
    afresh: boolean,
    look: () => Promise<boolean>,
  ): Promise<boolean | 'kept'> {
    const last = pool[key];
    if (!afresh && last && Date.now() - last.at < Math.min(last.took * 20, 60_000)) {
      return 'kept';
    }
    const started = Date.now();
    const complete = await look();
    pool[key] = complete ? { at: Date.now(), took: Date.now() - started } : undefined;
    return complete;
  }

  /**
   * Relations and details settle one photo a call. FL-2472: a step made one call, behind a look at every album, and
   * 350,000 photos would have taken weeks. A step now goes on for a record interval, the longest a cancel or a
   * pause may go unnoticed; while a download runs it still makes one call, as the step also starts the next download.
   */
  private async photoByPhoto(pool: TransferPool, one: () => Promise<boolean>): Promise<boolean> {
    const until = Date.now() + ICLOUD_RECORD_INTERVAL_MS;
    for (;;) {
      if (await one()) {
        return true;
      }
      if (pool.running.size > 0 || Date.now() >= until) {
        return false;
      }
    }
  }

  /**
   * Opt-in best-effort seeding of blank Frameleaf People names from iCloud `CPLPerson` + `CPLFaceCrop`
   * records. Re-checks live opt-in before querying, scopes records per library, and only applies
   * assignments for libraries whose bridge inventory finished with `complete: true`.
   */
  private async seedPeopleNamesForConnection(connection: ICloudConnection): Promise<void> {
    if (!this.people || typeof this.transport.capabilities !== 'function') {
      return;
    }
    try {
      const caps = await this.transport.capabilities();
      if (caps.people !== true) {
        return;
      }
      const inv = await this.repository.inventory(connection.id);
      const selectedLibraries = inv.libraries.filter(
        (lib) => connection.config.libraries.length === 0 || connection.config.libraries.includes(lib.id),
      );
      if (selectedLibraries.length === 0) {
        return;
      }

      const completeByLibrary: Array<{
        libraryKey: string;
        people: ICloudPersonRecord[];
        crops: ICloudFaceCropRecord[];
      }> = [];

      await this.repository.useSession(connection.id, connection.ownerId, async (current) => {
        // Re-check live opt-in so turning the setting off mid-run stops any People lookup.
        if (!current.encryptedSession || current.config.importPeopleNames !== true) {
          return { value: undefined };
        }
        let session = await this.transport.decodeSession(connection.id, current.encryptedSession);
        let sessionChanged = false;
        const maxPagesPerLibrary = 50;

        for (const lib of selectedLibraries) {
          const peopleRecords: ICloudPersonRecord[] = [];
          const cropRecords: ICloudFaceCropRecord[] = [];
          let cursor: unknown;
          let libraryComplete = false;
          for (let pageIndex = 0; pageIndex < maxPagesPerLibrary; pageIndex++) {
            const page = await this.transport.inventory({
              session,
              kind: 'people',
              library: lib.fields,
              ...(cursor !== undefined && { cursor }),
            });
            if (page.session) {
              session = page.session;
              sessionChanged = true;
            }
            for (const raw of page.records) {
              const person = parseICloudPerson(raw);
              if (person) {
                peopleRecords.push(person);
                continue;
              }
              const crop = parseICloudFaceCrop(raw);
              if (crop) {
                cropRecords.push(crop);
              }
            }
            if (page.complete) {
              libraryComplete = true;
              break;
            }
            if (!page.nextCursor) {
              break;
            }
            cursor = page.nextCursor;
          }
          if (!libraryComplete) {
            this.logger.warn(
              `iCloud connection ${connection.id}: skipping People name seeding for library ${lib.id} after reaching ${maxPagesPerLibrary}-page limit before completion`,
            );
            continue;
          }
          if (peopleRecords.length > 0 && cropRecords.length > 0) {
            completeByLibrary.push({ libraryKey: lib.id, people: peopleRecords, crops: cropRecords });
          }
        }

        const encryptedSession = sessionChanged
          ? await this.transport.encodeSession(connection.id, session)
          : undefined;
        return { value: undefined, encryptedSession };
      });

      for (const batch of completeByLibrary) {
        const result = await this.people.seedBlankPersonNames(
          connection.id,
          connection.ownerId,
          batch.libraryKey,
          batch.people,
          batch.crops,
        );
        if (result.namedPersonGroupIds.length > 0) {
          await this.persons?.onPeopleNamed(connection.ownerId, result.namedPersonGroupIds);
          this.logger.log(
            `iCloud connection ${connection.id}: seeded ${result.namedPersonGroupIds.length} unnamed people in ${batch.libraryKey} from ${result.matchedCrops} matched face crops`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(`iCloud connection ${connection.id}: people name seeding skipped (${message(error)})`);
    }
  }

  /**
   * the connection stops after eight transport failures; a download that worked since starts that count
   * again, so it means eight with nothing getting through, not eight over a whole library.
   */
  private async transportRecovered(connectionId: string, pool: TransferPool): Promise<void> {
    if (pool.downloaded) {
      pool.downloaded = false;
      try {
        await this.repository.transportRecovered(connectionId);
      } catch (error) {
        // housekeeping: failing here must not keep a failure from being recorded
        this.logger.warn(`iCloud connection ${connectionId}: ${message(error)}`);
      }
    }
  }

  /**
   * Real counts onto the run's row, and the lease renewed. The answer says whether to carry on.
   * `progressed` is a step that did work: it gives back the automatic retry an earlier lost claim spent (FL-1662).
   */
  private async record(
    claim: Claim,
    connectionId: string,
    phase: string,
    idleWaits: number,
    progressed = false,
    pool?: TransferPool,
  ) {
    // Sample live transfers before awaiting `counts()` so a slow library count does not miss short downloads.
    const liveBeforeCounts =
      phase === 'syncing' || phase === 'running' ? (this.staging.activeTransfersFor?.(connectionId) ?? []) : [];
    // Counting a library of hundreds of thousands takes a second or more. While a run is going the counts are
    // read again only after twenty times as long as the last reading took, so they cost a twentieth of the
    // database's time at most; a small library is still counted at every record.
    // never more than a minute stale, however slow one reading was
    const keep = pool?.counts ? Math.min(pool.counts.took * 20, 60_000) : 0;
    let counts = pool?.counts && Date.now() - pool.counts.at < keep ? pool.counts.value : undefined;
    if (!counts) {
      const started = Date.now();
      counts = await this.repository.counts(connectionId);
      if (pool) {
        pool.counts = { at: Date.now(), took: Date.now() - started, value: counts };
      }
    }
    const total = counts.resources ?? 0;
    const open = OPEN_RESOURCE_STATUSES.reduce((sum, status) => sum + (counts[status] ?? 0), 0);
    const processed = Math.max(0, total - open);
    const liveAfterCounts =
      phase === 'syncing' || phase === 'running' ? (this.staging.activeTransfersFor?.(connectionId) ?? []) : [];
    const activeTransfers = liveAfterCounts.length > 0 ? liveAfterCounts : liveBeforeCounts;
    return this.operations.setBulkResult(claim.operation.id, claim.claimToken, {
      result: { phase, counts, idleWaits, ...(activeTransfers.length > 0 && { activeTransfers }) },
      processedUnits: processed,
      totalUnits: total,
      progress: total > 0 ? (processed / total) * 100 : 0,
      leaseMs: ICLOUD_LEASE_MS,
      resetAutoRetries: progressed,
    });
  }

  /** Whether the run may carry on after a write: not cancelled, not paused, claim still ours. */
  private async proceed(
    claim: Claim,
    connectionId: string,
    written: MediaOperationWriteState | undefined,
  ): Promise<boolean> {
    const { id } = claim.operation;
    if (!written) {
      this.logger.warn(`iCloud sync run ${id}: claim lost, stopping`);
      return false;
    }
    if (written.status === MediaOperationStatus.Cancelling || written.cancelRequestedAt) {
      await this.acknowledgeCancel(claim, connectionId);
      this.logger.log(`iCloud sync run ${id} cancelled by its owner`);
      return false;
    }
    if (written.pauseRequestedAt) {
      if (await this.operations.settlePause(id, claim.claimToken)) {
        this.logger.log(`iCloud sync run ${id} paused by its owner`);
        return false;
      }
      // A withdrawn pause can continue; cancellation or claim loss cannot.
      if (!(await this.operations.heartbeat(id, claim.claimToken, ICLOUD_LEASE_MS, { requireActiveClaim: true }))) {
        await this.acknowledgeCancel(claim, connectionId);
        return false;
      }
    }
    return true;
  }

  private async acknowledgeCancel(claim: Claim, connectionId: string): Promise<void> {
    if (await this.operations.acknowledgeCancel(claim.operation.id, claim.claimToken, { released: false })) {
      await this.repository.endRun(connectionId, 'cancelled');
    }
  }

  /** Hand the run back for `delayMs` without spending an attempt: it is waiting, not failing. */
  private async wait(claim: Claim, connectionId: string, delayMs: number, idleWaits: number): Promise<void> {
    const written = await this.record(claim, connectionId, 'waiting', idleWaits);
    if (!(await this.proceed(claim, connectionId, written))) {
      return;
    }
    const delay = Math.min(ICLOUD_MAX_WAIT_MS, Math.max(0, Math.round(delayMs)));
    if (
      !(await this.operations.requeue(claim.operation.id, claim.claimToken, { delayMs: delay, returnAttempt: true }))
    ) {
      await this.acknowledgeCancel(claim, connectionId);
    }
  }

  /** Stop with a failure, unless the owner cancelled or paused first. */
  private async settle(claim: Claim, connectionId: string, code: string): Promise<void> {
    const recorded = Number(asObject(claim.operation.result).idleWaits ?? 0);
    const written = await this.record(claim, connectionId, 'stopped', Number.isSafeInteger(recorded) ? recorded : 0);
    if (!(await this.proceed(claim, connectionId, written))) {
      return;
    }
    await this.fail(claim, code);
  }

  /**
   * Report a failure. The first one puts the run back in the queue for its automatic retry; the
   * second is reported, and its owner is told unless the reason is the account, which the connection
   * has already told them about. The code is all that is recorded: a provider's message never is.
   */
  private async fail(claim: Claim, code: string): Promise<void> {
    const outcome = await this.operations.fail(claim.operation.id, claim.claimToken, { error: code, errorCode: code });
    const connectionId = asObject(claim.operation.snapshot).connectionId;
    if (outcome === 'failed' && typeof connectionId === 'string') {
      // The run record ends with the run; the next run carries on from a listing this one did not finish (FL-1685).
      await this.repository.endRun(connectionId, 'failed').catch(() => {});
    }
    // FL-538: a pause the administrator chose is not a failure to warn the owner about
    const trigger = asObject(claim.operation.snapshot).trigger;
    if (outcome === 'failed' && SIGN_IN_CODES.has(code) && trigger === 'schedule') {
      await this.repository
        .notify(
          claim.operation.ownerId,
          NotificationLevel.Warning,
          'iCloud Photos sign-in required',
          `Automatic sync for “${claim.operation.label}” paused because Apple requires you to sign in again. Open Utilities › iCloud Photos to verify your account.`,
          {
            template: { version: 1, key: 'icloud-reauth-required', args: { label: claim.operation.label } },
            dedupeHours: 24,
          },
        )
        .catch(() => {});
    } else if (outcome === 'failed' && !SIGN_IN_CODES.has(code) && code !== 'icloud_uploads_paused') {
      await this.repository
        .notify(
          claim.operation.ownerId,
          NotificationLevel.Error,
          'iCloud Photos sync stopped',
          `The sync of “${claim.operation.label}” stopped after an automatic retry. Open Utilities → iCloud Photos to review it and try again. Photos already imported are unchanged.`,
        )
        .catch(() => {});
    }
  }

  /**
   * One inventory page or one keyset materialization batch per step.
   *
   * The bridge is asked for the page without the connection's session lock: a page can take minutes, and holding
   * the lock that long refused every save that needs it (consent, settings) while a sync listed. A first pass under
   * the lock finds the page and its cursor; the answer is applied by a second pass only if that page, cursor and
   * session are still the ones asked about, so a sign-in, settings change or another step in between discards it.
   */
  private async enumerate(connection: ICloudConnection, pool?: TransferPool): Promise<boolean> {
    at(pool, 'finding the next listing page');
    let request = await this.listingPass(connection, undefined);
    // FL-2211: a step still queues up to five pages of photos, but each commits, so the connection is free between them
    for (let pass = 1; request === false && pass < 5; pass++) {
      request = await this.listingPass(connection, undefined);
    }
    if (typeof request === 'boolean') {
      return request;
    }
    at(pool, `asking the bridge for a page of ${request.kind}`);
    const fetched = { ...request, ...(await this.fetchListing(connection.id, request)) };
    if ('response' in fetched.result) {
      const supported = fetched.result.response.capabilities?.editedLivePhotoPairing === true;
      if (pool) {
        pool.editedLivePhotoPairing = supported;
      }
      this.repository.setBridgeEditedLivePhotoPairing?.(connection.id, supported);
    }
    at(pool, `saving a page of ${request.kind}`);
    const outcome = await this.listingPass(connection, fetched);
    // a page that went stale while the bridge answered is asked for again by the next step
    return outcome === true;
  }

  private async fetchListing(
    connectionId: string,
    request: ListingRequest,
  ): Promise<Pick<ListingFetch, 'sessionContent' | 'result'>> {
    let sessionContent: string | undefined;
    try {
      // FL-1951: a bridge from before nested albums lists the root for any albumId, so it is asked first
      if (request.kind === 'albums' && request.albumId && (await this.transport.capabilities()).nestedAlbums !== true) {
        return { result: { unsupported: true } };
      }
      const lookup = request.kind === 'lookup';
      if (lookup && (await this.transport.capabilities()).lookup !== true) {
        return { result: { unsupported: true } };
      }
      // FL-1955: a bridge from before library totals refuses the kind
      if (request.kind === 'counts' && (await this.transport.capabilities()).counts !== true) {
        return { result: { unsupported: true } };
      }
      // FL-1956: Shared Albums (SharedCollection zones) are asked for only from a bridge that lists them
      const collections =
        request.kind === 'libraries' && (await this.transport.capabilities()).sharedCollections === true;
      const session = await this.transport.decodeSession(connectionId, request.session);
      sessionContent = JSON.stringify(session);
      const response = await this.transport.inventory({
        session,
        kind: request.kind,
        library: request.library,
        albumId: request.albumId,
        ...(collections && { collections: true }),
        ...(lookup ? { recordIds: request.cursor as string[] } : { cursor: request.cursor }),
      });
      return {
        sessionContent,
        result: { response, session: await this.transport.encodeSession(connectionId, response.session) },
      };
    } catch (error) {
      return { sessionContent, result: { error } };
    }
  }

  /** Walks the listing under the session lock: true once listed, false for a step done, or the page to fetch. */
  private listingPass(connection: ICloudConnection, fetched: ListingFetch | undefined) {
    return this.repository.withSession<boolean | ListingRequest>(
      connection.id,
      connection.ownerId,
      async (current, db) => {
        if (current.state !== 'connected') {
          return { value: false };
        }
        let encryptedSession = current.encryptedSession!;
        let needed: ListingRequest | undefined;
        const loadedCheckpoints =
          typeof this.repository.checkpoints === 'function'
            ? await this.repository.checkpoints(current.id, db)
            : undefined;
        const getCheckpoint = (scope: string) =>
          loadedCheckpoints
            ? Promise.resolve(loadedCheckpoints.get(scope))
            : this.repository.checkpoint(current.id, scope, db);
        const materializeBatch = (libraryKey: string, library: ICloudLibrary): Promise<boolean> =>
          typeof this.repository.materializePage === 'function'
            ? this.repository.materializePage(current, libraryKey, library, db)
            : this.repository.materialize(current, libraryKey, library, db);
        const page = async (
          kind: ListingRequest['kind'],
          scope: string,
          libraryKey: string,
          library?: ICloudLibrary,
          albumId?: string,
          recordIds?: string[],
        ): Promise<boolean> => {
          // a lookup has no checkpoint: the suspects it asks about are its cursor
          const checkpoint = recordIds ? undefined : await getCheckpoint(scope);
          if (checkpoint?.complete) {
            return true;
          }
          const request: ListingRequest = {
            kind,
            scope,
            library,
            albumId,
            cursor: recordIds ?? checkpoint?.cursor,
            session: encryptedSession,
          };
          // The same page at the same cursor, asked with the session still stored (a sign-in replaces it; a
          // download that only re-encrypted or kept it does not discard the page).
          const answer =
            fetched &&
            fetched.scope === scope &&
            JSON.stringify(fetched.cursor ?? null) === JSON.stringify(request.cursor ?? null) &&
            (fetched.session === encryptedSession ||
              (fetched.sessionContent !== undefined &&
                fetched.sessionContent ===
                  JSON.stringify(await this.transport.decodeSession(current.id, encryptedSession))))
              ? fetched.result
              : undefined;
          fetched = undefined;
          if (!answer) {
            needed = request;
            return false;
          }
          if ('unsupported' in answer && recordIds) {
            // a bridge that cannot ask Apple leaves every suspect as it was: nothing is marked gone on a guess
            await this.repository.settleMissing(current.id, libraryKey, recordIds, [], db);
            return false;
          }
          if ('unsupported' in answer) {
            // FL-1954: an album page is marked, so run start never keeps it and a bridge upgrade lists it next run
            const cursor = kind === 'albums' ? UNSUPPORTED_PAGE : null;
            await this.repository.savePage(current.id, scope, libraryKey, [], cursor, true, db);
            return false;
          }
          if ('error' in answer) {
            // ponytail: totals are an extra, so failing to count skips them for this run instead of failing the
            // sync; a sign-in or rate limit is the session's, and stays visible
            const code = answer.error instanceof ICloudTransportError ? answer.error.code : undefined;
            const countsSkip = kind === 'counts' && !!code && !SIGN_IN_CODES.has(code) && code !== 'rate_limited';
            // FL-1956: a Shared Album Apple or the bridge will not read (left since the listing, an odd zone) is
            // skipped for this run the same way, so one album never stops the library; the next run asks again,
            // and two missed listings then end it
            const unreadable = ['icloud_transport_failed', 'invalid_request', 'resource_unavailable', 'unsupported'];
            const collectionSkip = library?.collection === true && unreadable.includes(code ?? '');
            if (!countsSkip && !collectionSkip) {
              throw answer.error;
            }
            // A Shared Album's feed stays where it was (its album and membership keep their last complete state and
            // the next run reads on from there); a marker that run start drops skips it for the rest of this run.
            const skipped = collectionSkip ? `skipped:${libraryKey}` : scope;
            await this.repository.savePage(current.id, skipped, libraryKey, [], null, true, db);
            return false;
          }
          const response = answer.response;
          encryptedSession = answer.session;
          // Never use a folder's listing from a bridge that doesn't say it filters by folder: it would be the root again.
          if (kind === 'albums' && albumId && response.capabilities?.nestedAlbums !== true) {
            await this.repository.savePage(current.id, scope, libraryKey, [], UNSUPPORTED_PAGE, true, db);
            return false;
          }
          if (kind === 'counts') {
            // FL-1955: the library's totals are kept as this step's checkpoint, for the run's counts to add up
            await this.repository.savePage(current.id, scope, libraryKey, [], libraryTotals(response.counts), true, db);
            return false;
          }
          if (recordIds) {
            const gone = response.records.flatMap((record) => {
              const { serverErrorCode, fields, recordName } = record as typeof record & { serverErrorCode?: string };
              const trashed = (fields?.isDeleted as { value?: unknown } | undefined)?.value;
              return serverErrorCode === 'NOT_FOUND' || (!serverErrorCode && (trashed === 1 || trashed === true))
                ? [recordName]
                : [];
            });
            await this.repository.settleMissing(
              current.id,
              libraryKey,
              recordIds,
              gone.filter((id) => recordIds.includes(id)),
              db,
            );
            return false;
          }
          let records = response.records;
          switch (kind) {
            case 'libraries': {
              records = records.map((raw) => {
                const zone = raw as unknown as ICloudLibrary;
                if (!zone.zoneID?.zoneName || !['private', 'shared'].includes(zone.area)) {
                  throw new Error('icloud_library_invalid');
                }
                const id = createHash('sha256')
                  .update(
                    JSON.stringify([
                      zone.area,
                      zone.zoneID.zoneName,
                      zone.zoneID.ownerRecordName ?? '',
                      zone.zoneID.zoneType ?? '',
                    ]),
                  )
                  .digest('hex');
                // FL-1956: a Shared Album is recorded (name and owner's database) but never synced yet: its own
                // record type keeps it out of the libraries every walk and the library picker read
                return {
                  recordName: id,
                  recordType: zone.collection === true ? 'SharedCollection' : 'Library',
                  fields: zone as unknown as Record<string, unknown>,
                  // FL-2446: Apple keeps listing a zone that was deleted, and answers nothing else about it
                  deleted: zone.deleted === true,
                };
              });

              break;
            }
            case 'albums': {
              // a folder's child without its own parentId still belongs to the folder it was listed under
              if (albumId) {
                records = records.map((record) =>
                  record.fields?.parentId
                    ? record
                    : { ...record, fields: { ...record.fields, parentId: { value: albumId } } },
                );
              }
              await this.repository.saveAlbums(current.id, libraryKey, records, db);

              break;
            }
            case 'memberships': {
              const snapshotId = checkpoint?.snapshotId ?? randomUUID();
              // Initialize a stable snapshot before any page can mark memberships absent.
              if (!checkpoint) {
                await this.repository.initializeCheckpoint(current.id, scope, snapshotId, db);
              }
              await this.repository.saveMembershipPage(
                current.id,
                libraryKey,
                albumId!,
                records,
                snapshotId,
                response.complete,
                db,
              );
              break;
            }
            case 'changes': {
              // FL-1954: albums and what is in them change through the feed, so a full re-listing is weekly
              await this.repository.saveAlbumChanges(current.id, libraryKey, records, db);
              break;
            }
            // No default
          }
          await this.repository.savePage(
            current.id,
            scope,
            libraryKey,
            records,
            response.nextCursor,
            response.complete,
            db,
          );
          if (
            kind === 'assets' &&
            typeof response.changeCursor === 'string' &&
            response.changeCursor.length > 0 &&
            !(await getCheckpoint(`changes:${libraryKey}`))
          ) {
            // Seed the zone's change cursor from the start of the full assets listing so `changes:<library>`
            // only fetches deltas that occurred during the listing instead of replaying the entire zone.
            await this.repository.savePage(
              current.id,
              `changes:${libraryKey}`,
              libraryKey,
              [],
              response.changeCursor,
              false,
              db,
            );
          }
          // FL-1956: only a listing that asked for Shared Albums can say one is gone
          if (kind === 'libraries' && response.complete && response.capabilities?.sharedCollections === true) {
            await this.repository.sweepCollections(current.id, db);
          }
          if ((kind === 'assets' || kind === 'changes') && library) {
            // FL-1685: this page's photos go in line for download now, not after the whole library is listed
            const assets = records.filter((record) => record.recordType === 'CPLAsset' && !record.deleted);
            this.repository.setBridgeEditedLivePhotoPairing?.(
              current.id,
              response.capabilities?.editedLivePhotoPairing === true,
            );
            await this.repository.materializeEarly(
              current,
              libraryKey,
              library,
              assets.map((record) => record.recordName),
              db,
            );
          }
          return false;
        };
        const walk = async (): Promise<boolean> => {
          if (!(await page('libraries', 'libraries', ''))) {
            return false;
          }
          const inventory = await this.repository.inventory(current.id, db);
          for (const { id: libraryKey, fields: library } of inventory.libraries) {
            if (current.config.libraries.length > 0 && !current.config.libraries.includes(libraryKey)) {
              continue;
            }
            // FL-1955: a library's totals mean nothing against a few albums, so an album selection has none
            if (
              current.config.albums.length === 0 &&
              !(await page('counts', `counts:${libraryKey}`, libraryKey, library))
            ) {
              return false;
            }
            if (!(await page('albums', `albums:${libraryKey}`, libraryKey, library))) {
              return false;
            }
            // FL-1951: the root listing holds only top-level albums and folders; each folder's children are listed
            // with its own checkpoint. Every pass re-reads the inventory, so a folder found inside one is listed on
            // the next pass, level by level, until every known folder is listed. A failure fails the run like any page.
            for (const folder of inventory.albums) {
              if (folder.libraryId !== libraryKey || !folder.folder) {
                continue;
              }
              const sourceId = folder.id.slice(libraryKey.length + 1);
              if (!(await page('albums', `albums:${folder.id}`, libraryKey, library, sourceId))) {
                return false;
              }
            }
            if (!(await page('assets', `assets:${libraryKey}`, libraryKey, library))) {
              return false;
            }
            if (!(await page('changes', `changes:${libraryKey}`, libraryKey, library))) {
              return false;
            }
            // FL-1893: Apple confirms what the listing did not see before anything is called deleted in iCloud
            const missing = await this.repository.missingRecords(current.id, libraryKey, db);
            if (
              missing.length > 0 &&
              !(await page('lookup', `lookup:${libraryKey}`, libraryKey, library, undefined, missing))
            ) {
              return false;
            }
            for (const album of inventory.albums) {
              // a folder has no photos of its own in iCloud, so it is never asked for any
              if (album.libraryId !== libraryKey || album.folder) {
                continue;
              }
              if (current.config.albums.length > 0 && !current.config.albums.includes(album.id)) {
                continue;
              }
              const sourceId = album.id.slice(libraryKey.length + 1);
              if (!(await page('memberships', `memberships:${album.id}`, libraryKey, library, sourceId))) {
                return false;
              }
            }
            if (!(await materializeBatch(libraryKey, library))) {
              return false;
            }
          }
          // FL-1956: each iOS 27 Shared Album is read whole through its change feed (an album is small, and its zone
          // is not assumed to have the library's rank indexes), then becomes one album of the iCloud collection.
          for (const { id: collectionKey, fields: collection } of inventory.collections ?? []) {
            if (
              current.config.albums.length > 0 &&
              !current.config.albums.includes(`${collectionKey}:${COLLECTION_ALBUM}`)
            ) {
              continue;
            }
            if ((await getCheckpoint(`skipped:${collectionKey}`))?.complete) {
              continue;
            }
            if (!(await page('changes', `changes:${collectionKey}`, collectionKey, collection))) {
              return false;
            }
            await this.repository.saveCollectionAlbum(current.id, collectionKey, collection, db);
            if (!(await materializeBatch(collectionKey, collection))) {
              return false;
            }
          }
          await this.repository.savePage(current.id, 'inventory-complete', '', [], null, true, db);
          return true;
        };
        const listed = await walk();
        return { value: needed ?? listed, encryptedSession };
      },
    );
  }

  private async finishResource(
    resource: ICloudResource,
    status: string,
    error: string | null = null,
    matchAssetIds?: string[],
  ) {
    const cleanup = (current: ICloudResource) => this.staging.cleanup(current);
    await (matchAssetIds
      ? this.repository.finish(resource, status, error, cleanup, matchAssetIds)
      : this.repository.finish(resource, status, error, cleanup));
  }

  private async transfer(
    connection: ICloudConnection,
    resource: ICloudResource,
    claim: Claim,
    pool: TransferPool,
  ): Promise<void> {
    try {
      if (resource.status !== 'committed') {
        const authority = {
          resourceId: resource.id,
          leaseToken: resource.leaseToken!,
          ownerId: connection.ownerId,
          // Owner 2026-11-22: a hidden iCloud photo is never held back; it imports Locked.
          includeHidden: true,
        };
        const reused = await this.recovery.verifyMapped(authority);
        if (reused && reused.outcome !== 'reused') {
          if (reused.reason && STRAIN_REASONS.has(reused.reason)) noteServerStrain();
          await this.finishResource(resource, reused.outcome, reused.reason ?? null);
          return;
        }
        if (!reused) {
          // FL-296: one path per item; a device holding the claim fetches it, and the sync waits
          const heldUntil = await this.identities.claimForSync(
            connection.ownerId,
            resource.sourceAssetId,
            connection.id,
          );
          if (heldUntil) {
            await this.repository.waitForClaim(resource, heldUntil);
            return;
          }
          const adopted = await this.adoption.adopt({
            ownerId: connection.ownerId,
            connectionId: connection.id,
            config: canonicalJson(connection.config),
            operationId: claim.operation.id,
            operationClaimToken: claim.claimToken,
            resourceId: resource.id,
            resourceLeaseToken: resource.leaseToken!,
          });
          if (adopted === 'retry') {
            await this.finishResource(resource, 'retry', 'identity_adoption_unavailable');
            return;
          }
          if (adopted === 'miss') {
            if (resource.role === 'edited-motion') {
              if (pool.editedLivePhotoPairing === undefined) {
                pool.editedLivePhotoPairing = (await this.transport.capabilities()).editedLivePhotoPairing === true;
              }
              if (!pool.editedLivePhotoPairing) {
                await this.finishResource(resource, 'unsupported', 'edited_live_photo_unsupported');
                return;
              }
            }
            const dynamicThrottle =
              connection.config.quietHours?.enabled === true && connection.config.quietHours.mode === 'throttle';
            const resolveMaxBytesPerSec = (): number | undefined => {
              const effectiveMbps = evaluateICloudQuietHours(connection.config).effectiveBandwidthMbps;
              return typeof effectiveMbps === 'number' && effectiveMbps > 0
                ? Math.floor((effectiveMbps * 1_000_000) / 8)
                : undefined;
            };
            const maxBytesPerSec = dynamicThrottle ? resolveMaxBytesPerSec : resolveMaxBytesPerSec();
            const path =
              maxBytesPerSec !== undefined
                ? await this.staging.download(connection, resource, undefined, maxBytesPerSec)
                : await this.staging.download(connection, resource);
            const stagedDigests = this.staging.consumeStagedDigests?.(path);
            pool.failedInARow = 0;
            pool.downloaded = true;
            if (pool.throttledConcurrency !== undefined) {
              pool.succeededSinceThrottle += 1;
              if (
                pool.succeededSinceThrottle >= pool.throttledConcurrency * 2 &&
                !serverStrainedSince(Date.now() - ICLOUD_STRAIN_CLEAR_MS)
              ) {
                pool.succeededSinceThrottle = 0;
                const nextCap = pool.throttledConcurrency + 2;
                pool.throttledConcurrency = nextCap >= connection.config.concurrency ? undefined : nextCap;
              }
            }
            const type = resource.source.type;
            if (type !== AssetType.Image && type !== AssetType.Video) {
              await this.finishResource(resource, 'unsupported', 'media_type_unsupported');
              return;
            }
            const result = await this.recovery.reconcile({
              ...authority,
              stagedPath: path,
              originalFileName:
                typeof resource.source.originalFileName === 'string' ? resource.source.originalFileName : resource.id,
              type,
              sourceHidden: resource.source.isHidden === true,
              sourceCreatedAt:
                typeof resource.source.fileCreatedAt === 'string' ? new Date(resource.source.fileCreatedAt) : undefined,
              ...(stagedDigests && { stagedDigests }),
            });
            if (!['imported', 'reused', 'repaired-missing', 'repaired-corrupt'].includes(result.outcome)) {
              if (result.reason && STRAIN_REASONS.has(result.reason)) noteServerStrain();
              await this.finishResource(resource, result.outcome, result.reason ?? null, result.matchAssetIds);
              return;
            }
          }
        }
      }
      const committed = await this.repository.resource(resource.id);
      if (committed?.status !== 'committed') {
        return;
      }
      if (
        committed.auditRequestId === null &&
        ['edited-image', 'edited-video', 'edited-motion'].includes(committed.role)
      ) {
        try {
          await this.relations.enqueue();
        } catch {
          throw new LocalEffectsPendingError();
        }
      }
      // FL-1983: an outbox written before 1.3.7 holds thumbnails beside metadata; metadata queues them after the move
      const withMetadata = committed.pendingJobs.some((job) => job.name === JobName.AssetExtractMetadata);
      for (const job of committed.pendingJobs) {
        if (withMetadata && job.name === JobName.AssetGenerateThumbnails) {
          continue;
        }
        if (job.name === JobName.AssetExtractMetadata || job.name === JobName.AssetGenerateThumbnails) {
          const data: IEntityJob = { id: job.data.id };
          if (job.data.source === 'upload') {
            data.source = job.data.source;
          }
          if ('notify' in job.data && typeof job.data.notify === 'boolean') {
            data.notify = job.data.notify;
          }
          await this.jobs.queue({ name: job.name, data });
        } else {
          throw new Error('icloud_outbox_job_invalid');
        }
      }
      await this.repository.clearOutbox(resource);
      await this.repository.finalize(resource, () => this.staging.cleanup(committed));
    } catch (error) {
      if (isLockContention(error)) noteServerStrain();
      const editReason = editAuthorityReviewReason(error);
      // Our own failures are thrown as a stable code (`staging_disk_full`, `source_size_mismatch`); that code is
      // the reason kept on the item. Anything else is a message, which is logged and never stored.
      const own = ownCode(error);
      const reason =
        editReason ??
        (error instanceof LocalEffectsPendingError
          ? 'local_effects_pending'
          : error instanceof ICloudTransportError
            ? error.code
            : (own ?? 'icloud_transfer_failed'));
      if (reason !== 'icloud_cancelled') {
        this.logger.warn(`iCloud item ${resource.id} not transferred: ${reason} (${errorKind(error)})`);
      }
      const current = await this.repository.resource(resource.id);
      if (isLockContention(error) && current?.status !== 'committed') {
        // A busy database says nothing about the photo: it must not use up its tries, which end in "failed" and a
        // deleted staged file.
        try {
          await retryLockContention(undefined, () =>
            this.repository.waitForClaim(resource, new Date(Date.now() + ICLOUD_LOCK_RETRY_MS), reason),
          );
        } catch (handBackError) {
          if (!isLockContention(handBackError)) throw handBackError;
          // Still locked: one photo must not end the run. It is claimed again once its lease runs out.
          this.logger.warn(`iCloud item ${resource.id} not handed back: ${errorKind(handBackError)}`);
        }
        return;
      }
      await this.finishResource(
        resource,
        current?.status === 'committed' ? 'committed' : editReason ? 'needs-review' : 'retry',
        reason,
      );
      if (error instanceof ICloudTransportError && error.code === 'resource_changed') {
        await this.repository.refreshResource(resource);
        return;
      }
      if (error instanceof ICloudTransportError) {
        throw error;
      }
      if (own && STAGING_FOLDER_CODES.has(own)) {
        // the staging folder: every photo would fail the same way, so the connection says why
        throw new ICloudTransportError(own);
      }
    }
  }

  private async failure(id: string, ownerId: string, error: unknown, attempt?: ICloudAuthAttempt): Promise<void> {
    const code = failureCode(error);
    if (code === 'invalid_change_token') {
      await this.repository.invalidateCursor(id, ownerId);
      return;
    }
    if (['rate_limited', 'icloud_transport_failed', 'icloud_transport_timeout'].includes(code)) {
      const retryAfterSeconds =
        code === 'rate_limited' && error instanceof ICloudTransportError ? error.retryAfterSeconds : undefined;
      if (retryAfterSeconds !== undefined) {
        await this.repository.defer(id, ownerId, code, retryAfterSeconds);
      } else {
        await this.repository.defer(id, ownerId, code);
      }
      return;
    }
    const state =
      code === 'reauthentication_required' || code === ACCOUNT_LOCKED
        ? 'reauthentication-required'
        : code === 'device_approval_required'
          ? 'awaiting-device-approval'
          : 'error';
    await this.repository.block(id, ownerId, state, code, ...(attempt ? [attempt] : []));
  }
}
