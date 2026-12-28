import { ConflictException, Injectable } from '@nestjs/common';
import { Kysely, RawBuilder, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import {
  ICLOUD_DEFAULT_MAX_STAGING_BYTES,
  ICLOUD_MAX_CONCURRENCY,
  type ICloudAuthDto,
  type ICloudConfig,
  type ICloudQueueItemStatus,
} from 'src/dtos/icloud-sync.dto.js';
import {
  AssetStatus,
  MediaOperationDestination,
  MediaOperationKind,
  NotificationLevel,
  NotificationType,
} from 'src/enum.js';
import { recordSyncIdentity, releaseSyncClaim } from 'src/repositories/icloud-identity.repository.js';
import { lockICloudItemClaims } from 'src/repositories/icloud-item-claim-lock.js';
import { ICloudScheduledStagingRepository } from 'src/repositories/icloud-scheduled-staging.repository.js';
import { MEDIA_OPERATION_CHANNEL, type MediaOperation } from 'src/repositories/media-operation.repository.js';
import { DB } from 'src/schema/index.js';
import {
  parseICloudAlbum,
  parseICloudRelation,
  resourcesForICloudAsset,
  sanitizeICloudFields,
} from 'src/utils/icloud-records.js';
import {
  ICLOUD_RELEASED_REVIEW_REASONS,
  ICLOUD_REVIEW_GROUP_REASONS,
  ICLOUD_REVIEW_KEEP_GROUPS,
  type ICloudReviewDifference,
  type ICloudReviewEffect,
  type ICloudReviewGroup,
} from 'src/utils/icloud-review.js';
import { matchesICloudFilters } from 'src/utils/icloud-schedule.js';
import { liveICloudSuccessor } from 'src/utils/icloud-successor.js';
import { icloudMediaKinds } from 'src/utils/media-kinds.js';
import { ACTIVE_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';
import {
  type SystemNotificationTemplate,
  notificationLocaleOf,
  renderSystemNotification,
} from 'src/utils/notification-locale.js';
import { getPreferences } from 'src/utils/preferences.js';
import { canonicalJson } from 'src/utils/studio-project.js';

const normalizedICloudConfigScope = (config: Partial<ICloudConfig> | undefined) => ({
  libraries: [...(config?.libraries ?? [])],
  albums: [...(config?.albums ?? [])],
  includeEdits: config?.includeEdits ?? true,
  includeHidden: config?.includeHidden ?? false,
  recoverExternalAsManaged: config?.recoverExternalAsManaged ?? false,
  startDate: config?.startDate ?? null,
  endDate: config?.endDate ?? null,
  mediaTypes: config?.mediaTypes ?? 'all',
  maxFileSizeMb: config?.maxFileSizeMb ?? null,
});

/**
 * Returns true only when inventory/selection-affecting fields change. Runtime transfer/scheduling
 * knobs (`maxBandwidthMbps`, `quietHours`, `syncOrder`, `concurrency`, `stagingBytes`, `automatic`,
 * `intervalHours`) do not invalidate checkpoints or active leases.
 */
export const icloudConfigScopeChanged = (
  previous: Partial<ICloudConfig> | undefined,
  next: Partial<ICloudConfig>,
): boolean => canonicalJson(normalizedICloudConfigScope(previous)) !== canonicalJson(normalizedICloudConfigScope(next));

/**
 * Applies edit/capability/content filters to an asset's normalized resources and drops any Live Photo
 * motion companion whose paired still was filtered out (e.g. by `maxFileSizeMb`).
 */
export const filterMaterializableICloudResources = <
  T extends { expectedSize: number; role: string; source: { type?: unknown; fileCreatedAt?: unknown } },
>(
  config: ICloudConfig,
  normalized: readonly T[],
  allowEditedMotion: boolean,
): T[] => {
  const eligible = normalized.filter((resource) => {
    // A hidden iCloud photo always comes in, and arrives Locked (owner 2026-11-22).
    if (!config.includeEdits && resource.role.startsWith('edited-')) {
      return false;
    }
    if (!allowEditedMotion && resource.role === 'edited-motion') {
      return false;
    }
    return matchesICloudFilters(config, resource).allowed;
  });
  const hadOriginal = normalized.some((resource) => resource.role === 'original');
  const hadEditedImage = normalized.some((resource) => resource.role === 'edited-image');
  const hasAllowedOriginal = eligible.some((resource) => resource.role === 'original');
  const hasAllowedEditedImage = eligible.some((resource) => resource.role === 'edited-image');
  return eligible.filter((resource) => {
    if (resource.role === 'motion' && hadOriginal && !hasAllowedOriginal) {
      return false;
    }
    if (resource.role === 'edited-motion' && hadEditedImage && !hasAllowedEditedImage) {
      return false;
    }
    return true;
  });
};

export const icloudAuthAttemptLimit = (action: ICloudAuthDto['action'] = 'login'): number => {
  if (action === 'validate') {
    return 60;
  }
  if (action === 'login') {
    return 10;
  }
  return 30;
};

/** Resources at or above this size are treated as large transfers and capped to avoid bandwidth contention. */
export const ICLOUD_LARGE_FILE_BYTES = 1024 ** 3;
/** Maximum simultaneous large (1 GiB+) downloads per connection; smaller items still fill remaining slots. */
export const ICLOUD_LARGE_FILE_CONCURRENCY = 2;
/**
 * Files at or above 10 GB are not counted against per-connection or server-wide staging byte budgets so
 * unusually large videos (10–50 GB+) can always process; concurrency and real OS free disk space still apply.
 */
export const ICLOUD_STAGING_EXEMPT_BYTES = 10 * 1000 ** 3;

export type ICloudLibrary = {
  area: 'private' | 'shared';
  zoneID: {
    zoneName: string;
    ownerRecordName?: string;
    zoneType?: string;
  };
  /** FL-1956: a Shared Album's zone (SharedCollection), with its title when the bridge could read it. */
  collection?: boolean;
  title?: string;
  /** FL-2446: Apple still lists the zone, but it was deleted in iCloud. */
  deleted?: boolean;
};
/** FL-1956: a Shared Album this account made, one it joined, or one that ended in iCloud (kept, not synced). */
export type ICloudSharedAlbum = 'made' | 'joined' | 'ended';
/** FL-1956: the one album a Shared Album's zone becomes, keyed by the zone's collection key. */
export const COLLECTION_ALBUM = 'collection';
export type ICloudConnection = {
  id: string;
  ownerId: string;
  label: string;
  state: string;
  config: ICloudConfig;
  encryptedSession: string | null;
  lastError: string | null;
  nextRunAt: Date | null;
  /** FL-296: the Apple Account, masked, from the last sign-in. */
  accountHint?: string | null;
  authAttempts?: number;
  authRetryAt?: Date | null;
  createdAt?: Date;
};
/** FL-2211: one admitted sign-in step. Admission counts up inside a window, so no two steps share both values. */
export type ICloudAuthAttempt = Pick<ICloudConnection, 'authAttempts' | 'authRetryAt'>;
/** Whether no other sign-in step was admitted after this one. */
export const isLatestAuth = (row: ICloudAuthAttempt, attempt: ICloudAuthAttempt) =>
  row.authAttempts === attempt.authAttempts && row.authRetryAt?.getTime() === attempt.authRetryAt?.getTime();
export type ICloudResource = {
  id: string;
  auditRequestId?: string | null;
  nextAttemptAt?: Date | null;
  connectionId: string;
  ownerId: string;
  libraryKey: string;
  library: ICloudLibrary;
  sourceAssetId: string;
  recordId: string;
  resourceKey: string;
  role: string;
  fingerprint: string;
  source: Record<string, unknown>;
  expectedSize: number;
  status: string;
  sha1: Buffer | null;
  sha256: Buffer | null;
  assetId: string | null;
  path: string | null;
  stagingPath: string | null;
  promotedPath: string | null;
  expectedTarget: Record<string, unknown> | null;
  verification: Record<string, unknown> | null;
  pendingJobs: Array<{
    name: string;
    data: {
      id: string;
      source?: string;
    };
  }>;
  attempts: number;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  reservedBytes: number;
  lastError: string | null;
};
/** Why a run was queued (FL-68). Recorded on the run's snapshot, never used to authorize anything. */
export type ICloudRunTrigger = 'schedule' | 'manual' | 'authenticated' | 'retry' | 'rescan';
/**
 * What asking for a run did (FL-68).
 *
 * - `created`: a new durable run was queued.
 * - `existing`: the connection already had an unfinished run; that one is the answer.
 * - `busy`: a retry or rescan was asked for while a run is unfinished (`operation`). Both rewrite the
 *   checkpoints the running one is reading, so they wait for it to finish or be cancelled.
 * - `not-ready`: the connection is not signed in (or is waiting for verification).
 * - `not-due`: a scheduled run found the connection not due yet.
 * - `not-found`: no such connection for this owner, or it was disconnected.
 */
export type ICloudRunQueueResult =
  | {
      outcome: 'created' | 'existing' | 'busy';
      operation: MediaOperation;
    }
  | {
      outcome: 'not-ready' | 'not-due' | 'not-found';
    };
/** What removing a disconnected connection did (FL-68). */
export type ICloudRemoveResult = 'removed' | 'not-found' | 'still-connected' | 'busy' | 'in-flight';
/** One reconciliation finding a person may need to look at (FL-68). */
export type ICloudReviewPage = {
  total: number;
  page: number;
  pages: number;
  size: number;
  groups: Array<{ group: ICloudReviewGroup; count: number }>;
  effects: { useExisting: number; keepCurrent: number; tryAgain: number };
  privateWaiting: number;
  hiddenLocked: number;
  items: Array<{
    resourceId: string;
    group: ICloudReviewGroup;
    effect: ICloudReviewEffect;
    reason: string;
    fileName: string | null;
    takenAt: string | null;
    previewAssetId: string | null;
    icloudAssetId: string | null;
    relatedAssetIds: string[];
    differences: ICloudReviewDifference[];
    fileSize: number | null;
    camera: string | null;
  }>;
};

type ICloudReviewRow = Omit<ICloudReviewPage['items'][number], 'relatedAssetIds' | 'differences' | 'fileSize'> & {
  fileSize: string | null;
  icloudFavorite: string | null;
  libraryFavorite: boolean | null;
  libraryTakenAt: Date | null;
  icloudVideo: string | null;
  libraryVideo: string | null;
  icloudEdits: number | null;
  libraryEdits: number | null;
  relatedAssetIds: string[] | null;
};

/** Only what differs is listed. */
const reviewDifferences = (row: ICloudReviewRow): ICloudReviewDifference[] => {
  const differences: ICloudReviewDifference[] = [];
  if (row.group === 'details') {
    const icloud = row.takenAt ? new Date(row.takenAt) : null;
    if (icloud && row.libraryTakenAt && icloud.getTime() !== row.libraryTakenAt.getTime()) {
      differences.push({
        field: 'date-taken',
        icloud: icloud.toISOString(),
        library: row.libraryTakenAt.toISOString(),
      });
    }
    if (
      row.icloudFavorite !== null &&
      row.libraryFavorite !== null &&
      (row.icloudFavorite === 'true') !== row.libraryFavorite
    ) {
      differences.push({ field: 'favorite', icloud: row.icloudFavorite, library: String(row.libraryFavorite) });
    }
  }
  if (row.group === 'live-photo' && row.icloudVideo !== row.libraryVideo) {
    differences.push({ field: 'live-video', icloud: row.icloudVideo, library: row.libraryVideo });
  }
  if (row.group === 'edits' && row.icloudEdits !== null && row.icloudEdits !== row.libraryEdits) {
    differences.push({ field: 'edits', icloud: String(row.icloudEdits), library: String(row.libraryEdits ?? 0) });
  }
  return differences;
};

const REVIEW_EFFECT_KEYS = {
  'use-existing': 'useExisting',
  'keep-current': 'keepCurrent',
  'try-again': 'tryAgain',
} as const;

const reviewGroupSql = sql.raw(
  `CASE ${Object.entries(ICLOUD_REVIEW_GROUP_REASONS)
    .map(([group, reasons]) => `WHEN f.reason IN (${reasons.map((reason) => `'${reason}'`).join(',')}) THEN '${group}'`)
    .join(' ')} ELSE 'other' END`,
);
const reviewEffectSql = sql.raw(
  `CASE WHEN f.reason IN (${ICLOUD_REVIEW_KEEP_GROUPS.flatMap((group) => ICLOUD_REVIEW_GROUP_REASONS[group])
    .map((reason) => `'${reason}'`)
    .join(',')}) THEN 'keep-current' ELSE 'try-again' END`,
);

export type ICloudReviewItem = {
  resourceId: string;
  kind: 'review' | 'failed' | 'unsupported' | 'kept-trashed' | 'source-removed';
  reason: string | null;
  fileName: string | null;
  role: string;
  assetId: string | null;
};
/** Connection states a run may start from, by trigger. Anything else needs the account first. */
const RUNNABLE_STATES: Record<ICloudRunTrigger, readonly string[]> = {
  schedule: ['connected'],
  authenticated: ['connected'],
  // `paused` is where the Pause control of the first release left a connection, session intact.
  manual: ['connected', 'paused'],
  retry: ['connected', 'paused', 'error'],
  rescan: ['connected', 'paused', 'error'],
};
export type ICloudRecord = {
  recordName: string;
  recordType?: string;
  recordChangeTag?: string;
  fields?: Record<string, unknown>;
  deleted?: boolean;
};
/** FL-1472: the item's library photo has an open missing or damaged file problem (`r` is the resource). */
const hasOpenFileProblem = sql`EXISTS (SELECT 1 FROM public.asset_health h WHERE h."assetId" = r."assetId"
  AND h.category IN ('missing', 'corrupt') AND h."resolvedAt" IS NULL AND h."dismissedAt" IS NULL)`;
/**
 * The `nextAttemptAt` of an item Library care asked for: due since the epoch, which is how a claim finds it
 * ahead of the line through an index. A try that fails gives it an ordinary back-off, and its place in line.
 */
const ICLOUD_ASKED_AT = sql`to_timestamp(0)`;
/** The item's library photo is there to be used as it is: the owner's, not in the trash, a managed file on line. */
const hasUsablePhoto = sql`EXISTS (SELECT 1 FROM public.asset a WHERE a.id = r."assetId" AND a."ownerId" = r."ownerId"
  AND a."deletedAt" IS NULL AND a.status = ${AssetStatus.Active} AND NOT a."isExternal" AND NOT a."isOffline")`;

/** Resource statuses still owed work. Everything else is settled, one way or another. */
/** FL-1954: the cursor of a page completed empty because the bridge could not list it; never kept between runs. */
export const UNSUPPORTED_PAGE = { unsupported: true };
export const OPEN_RESOURCE_STATUSES = ['pending', 'retry', 'staging', 'validated', 'promoted', 'committed'];

@Injectable()
export class ICloudSyncRepository {
  private readonly editedLivePhotoPairingByConnection = new Map<string, boolean>();

  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
    private staging: ICloudScheduledStagingRepository,
  ) {}
  async active<T>(callback: (db: Kysely<DB>) => Promise<T>, transaction?: Kysely<DB>): Promise<T> {
    return transaction ? callback(transaction) : this.db.transaction().execute(callback);
  }
  async countActiveRuns(): Promise<number> {
    const { rows } = await sql<{ running: number }>`SELECT count(*)::int AS running FROM media_operation o
      WHERE o.kind = ${MediaOperationKind.ICloudSync}
        AND o.snapshot->>'task' IS DISTINCT FROM 'identity-audit' AND o.snapshot->>'task' IS DISTINCT FROM 'identity-audit-weekly'
        AND o.status = ANY(${[...ACTIVE_MEDIA_OPERATION_STATUSES]}::text[])`.execute(this.db);
    return rows[0]?.running ?? 0;
  }

  async list(ownerId: string): Promise<ICloudConnection[]> {
    return await sql<ICloudConnection>`SELECT * FROM public.icloud_connection WHERE "ownerId" = ${ownerId}::uuid ORDER BY "createdAt"`
      .execute(this.db)
      .then((result) => result.rows);
  }
  async get(id: string, ownerId?: string): Promise<ICloudConnection | undefined> {
    return await sql<ICloudConnection>`SELECT * FROM public.icloud_connection WHERE id = ${id}::uuid
      ${ownerId ? sql`AND "ownerId" = ${ownerId}::uuid` : sql``}`
      .execute(this.db)
      .then((result) => result.rows[0]);
  }
  /**
   * Add a connection, or answer undefined when the owner already has `limit` (FL-68). The count and
   * the insert share one per-owner lock, so two requests at once cannot both take the last place.
   */
  async create(
    ownerId: string,
    label: string,
    config: ICloudConfig,
    limit: number = Number.MAX_SAFE_INTEGER,
  ): Promise<ICloudConnection | undefined> {
    return this.active(async (db) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`icloud-connections:${ownerId}`}, 0))`.execute(db);
      const { rows } = await sql<{
        count: number;
      }>`SELECT count(*)::int AS count FROM public.icloud_connection
        WHERE "ownerId" = ${ownerId}::uuid`.execute(db);
      if ((rows[0]?.count ?? 0) >= limit) {
        return;
      }
      return await sql<ICloudConnection>`INSERT INTO public.icloud_connection ("ownerId", label, config)
      VALUES (${ownerId}::uuid, ${label}, ${config}::jsonb) RETURNING *`
        .execute(db)
        .then((result) => result.rows[0]);
    });
  }
  /**
   * A sign-in step still "authenticating" long after any step could last means the server stopped during it.
   * It then asks for a new sign-in. True when it did.
   */
  async expireStaleSignIn(id: string, ownerId: string, olderThanMs: number): Promise<boolean> {
    return this.active(async (db) => {
      const { rows } = await sql`UPDATE public.icloud_connection
        SET state = 'reauthentication-required', "lastError" = NULL, "updatedAt" = now()
        WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND state = 'authenticating'
          AND "updatedAt" < now() - make_interval(secs => ${olderThanMs / 1000}::double precision)
          AND "lastError" IS DISTINCT FROM 'owner_removed'
        RETURNING id`.execute(db);
      return rows.length > 0;
    });
  }
  async update(
    id: string,
    ownerId: string,
    update: Partial<
      Pick<
        ICloudConnection,
        'label' | 'state' | 'config' | 'lastError' | 'nextRunAt' | 'encryptedSession' | 'accountHint'
      >
    >,
  ): Promise<void> {
    const entries = Object.entries(update).filter(([, value]) => value !== undefined);
    if (entries.length === 0) {
      return;
    }
    await this.active(async (db) => {
      const previous = update.config
        ? (
            await sql<{ config: ICloudConfig }>`SELECT config FROM public.icloud_connection
              WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND "lastError" IS DISTINCT FROM 'owner_removed'
              FOR NO KEY UPDATE`.execute(db)
          ).rows[0]
        : undefined;
      const { rows: changed } =
        await sql`UPDATE public.icloud_connection SET ${sql.join(entries.map(([key, value]) => sql`${sql.id(key)} = ${key === 'config' ? sql`${value}::jsonb` : sql`${value}`}`))}, "updatedAt" = now()
        WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND "lastError" IS DISTINCT FROM 'owner_removed' RETURNING id`.execute(
          db,
        );
      if (changed.length === 0) {
        return;
      }
      if (update.encryptedSession !== undefined) {
        // This explicit setter replaces credentials. Normal provider refresh uses withSession;
        // randomized ciphertext there must not retire otherwise-current owner consent.
        const {
          rows: [installed],
        } = await sql<{
          table: string | null;
          upgraded: boolean;
        }>`SELECT
          to_regclass('public.icloud_weekly_grant')::text AS table,
          EXISTS (SELECT 1 FROM pg_attribute
            WHERE attrelid=to_regclass('public.icloud_identity_audit') AND attname='purpose'
              AND NOT attisdropped) AS upgraded`.execute(db);
        if (!installed.table && installed.upgraded) {
          throw new ConflictException('Weekly authority schema is unavailable');
        }
        if (installed.table) {
          await sql`UPDATE public.icloud_weekly_grant SET enabled=false,"includeProtected"=false,
            "pinBinding"=NULL,generation=generation+1,"revokedAt"=clock_timestamp()
            WHERE "connectionId"=${id}::uuid AND "ownerId"=${ownerId}::uuid AND enabled`.execute(db);
        }
      }
      if (update.config && icloudConfigScopeChanged(previous?.config, update.config)) {
        await sql`UPDATE public.icloud_resource SET source=source || '{"current":false}'::jsonb,
          "leaseToken"=NULL,"leaseExpiresAt"=NULL WHERE "connectionId"=${id}::uuid AND "ownerId"=${ownerId}::uuid AND status<>'committed'
          AND ("auditRequestId" IS NULL OR status<>'finalized')`.execute(db);
        await sql`DELETE FROM public.icloud_checkpoint WHERE "connectionId"=${id}::uuid`.execute(db);
      }
    });
  }
  async withSession<T>(
    id: string,
    ownerId: string,
    callback: (
      connection: ICloudConnection,
      db: Kysely<DB>,
    ) => Promise<{
      value: T;
      encryptedSession?: string;
      state?: string;
      /** Written in the same statement, so nothing newer can land between them and be overwritten. */
      fields?: Partial<Pick<ICloudConnection, 'lastError' | 'nextRunAt' | 'accountHint'>>;
    }>,
  ): Promise<T> {
    return this.active(async (db) => {
      const rows = await sql<ICloudConnection>`SELECT * FROM public.icloud_connection WHERE id = ${id}::uuid
        AND "ownerId" = ${ownerId}::uuid AND "lastError" IS DISTINCT FROM 'owner_removed' FOR NO KEY UPDATE`.execute(
        db,
      );
      const connection = rows.rows[0];
      if (!connection) {
        throw new Error('icloud_connection_not_found');
      }
      const result = await callback(connection, db);
      const fields = Object.entries(result.fields ?? {}).filter(([, value]) => value !== undefined);
      await sql`UPDATE public.icloud_connection SET ${sql.join([
        sql`"encryptedSession" = ${result.encryptedSession ?? connection.encryptedSession}`,
        sql`state = ${result.state ?? connection.state}`,
        ...fields.map(([key, value]) => sql`${sql.id(key)} = ${value}`),
      ])}, "updatedAt" = now() WHERE id = ${id}::uuid`.execute(db);
      return result.value;
    });
  }
  /**
   * Runs `callback` with the connection's session without holding its row lock, for a call that may wait long on
   * Apple (a download). Holding the lock there stopped the listing behind every slow download (FL-1728). The
   * session the call returns is written back only if nobody changed or locked the connection meanwhile, so concurrent
   * downloads never queue on the connection row or replace a newer session.
   */
  async useSession<T>(
    id: string,
    ownerId: string,
    callback: (connection: ICloudConnection) => Promise<{ value: T; encryptedSession?: string }>,
  ): Promise<T> {
    const connection = (
      await sql<ICloudConnection>`SELECT * FROM public.icloud_connection WHERE id = ${id}::uuid
        AND "ownerId" = ${ownerId}::uuid AND "lastError" IS DISTINCT FROM 'owner_removed'`.execute(this.db)
    ).rows[0];
    if (!connection) {
      throw new Error('icloud_connection_not_found');
    }
    const result = await callback(connection);
    if (result.encryptedSession && result.encryptedSession !== connection.encryptedSession) {
      await sql`WITH target AS (
        SELECT id FROM public.icloud_connection
        WHERE id = ${id}::uuid AND "encryptedSession" IS NOT DISTINCT FROM ${connection.encryptedSession}
        FOR NO KEY UPDATE SKIP LOCKED
      )
      UPDATE public.icloud_connection c SET "encryptedSession" = ${result.encryptedSession}, "updatedAt" = now()
      FROM target WHERE c.id = target.id`.execute(this.db);
    }
    return result.value;
  }
  /**
   * Counts one sign-in step and marks the connection "authenticating" in the same statement: marked separately, a
   * step could clear the lock a newer one had just recorded. Multi-step 2FA/SMS/PCS actions receive a higher
   * per-window cap than raw password login while still advancing `authAttempts` monotonically for `isLatestAuth`.
   */
  async admitAuth(
    id: string,
    ownerId: string,
    action: ICloudAuthDto['action'] = 'login',
  ): Promise<ICloudAuthAttempt | undefined> {
    const limit = icloudAuthAttemptLimit(action);
    return this.active(
      async (db) =>
        (
          await sql<ICloudAuthAttempt>`UPDATE public.icloud_connection
      SET state = 'authenticating', "lastError" = NULL, "updatedAt" = now(),
        "authAttempts" = CASE WHEN "authRetryAt" < now() THEN 1 ELSE "authAttempts" + 1 END,
        "authRetryAt" = CASE WHEN "authRetryAt" IS NULL OR "authRetryAt" < now() THEN now() + interval '15 minutes' ELSE "authRetryAt" END
      WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid
        AND "lastError" IS DISTINCT FROM 'owner_removed'
        AND ("authAttempts" < ${limit} OR "authRetryAt" < now()) RETURNING "authAttempts", "authRetryAt"`.execute(db)
        ).rows[0],
    );
  }
  async disconnect(id: string, ownerId: string): Promise<void> {
    await this.active(async (db) => {
      await sql`UPDATE public.icloud_connection SET state = 'disconnected', "encryptedSession" = NULL, "nextRunAt" = NULL,
        "updatedAt" = now() WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid`.execute(db);
      await sql`UPDATE public.icloud_resource SET "leaseToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
        WHERE "connectionId" = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND status NOT IN ('committed', 'finalized', 'removed')`.execute(
        db,
      );
    });
  }
  /**
   * FL-1472: Library care asks iCloud for a photo whose file is missing or damaged. Each current iCloud item it came
   * from goes back in line, first in the next run, failed or held for review included (the run checks it as it did
   * the first time). Items another run holds, edits, audits and reviews that still hold a staged file are left as they
   * are. Returns the connections that were asked: whether each checks by itself, and is free to (no back-off the
   * provider asked for).
   */
  async requestRepair(
    ownerId: string,
    assetId: string,
  ): Promise<{ connectionId: string; automatic: boolean; due: boolean }[]> {
    return this.active(async (db) => {
      const { rows } = await sql<{ connectionId: string; automatic: boolean; due: boolean }>`WITH asked AS (
          UPDATE public.icloud_resource r SET source = r.source || '{"repairRequested":true}'::jsonb,
            status = CASE WHEN r.status IN ('pending','retry') THEN r.status ELSE 'pending' END,
            attempts = CASE WHEN r.status IN ('failed','needs-review') THEN 0 ELSE r.attempts END,
            "expectedTarget" = CASE WHEN r.status = 'finalized' THEN NULL ELSE r."expectedTarget" END,
            "promotedPath" = CASE WHEN r.status = 'finalized' THEN NULL ELSE r."promotedPath" END,
            "nextAttemptAt" = ${ICLOUD_ASKED_AT}, "updatedAt" = now()
          FROM public.icloud_connection c
          WHERE c.id = r."connectionId" AND c.state = 'connected' AND r."ownerId" = ${ownerId}::uuid AND r."assetId" = ${assetId}::uuid
            AND r."auditRequestId" IS NULL AND NOT coalesce(r.verification ? 'auditValidationInputs', false)
            AND r.role NOT LIKE 'edited-%' AND coalesce((r.source->>'current')::boolean, true)
            AND r.status IN ('pending','retry','finalized','failed','needs-review')
            AND (r.status <> 'needs-review' OR r."stagingPath" IS NULL)
            AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt" < now())
          RETURNING r."connectionId", coalesce((c.config->>'automatic')::boolean, false) AS automatic,
            coalesce(c."nextRunAt" <= now(), true) AS due)
        SELECT DISTINCT "connectionId", automatic, due FROM asked`.execute(db);
      return rows;
    });
  }
  /**
   * FL-1472: the answer to Library care's ask, in the history of the photo's open problems: `ok` when the item
   * brought the photo back, `not-found` when it ended without it. Only an asked item answers, once.
   */
  private async answerRepair(db: Kysely<DB>, resource: ICloudResource, outcome: 'ok' | 'not-found') {
    if (resource.source?.repairRequested !== true || !resource.assetId) {
      return;
    }
    await sql`UPDATE public.icloud_resource SET source = source - 'repairRequested' WHERE id = ${resource.id}::uuid`.execute(
      db,
    );
    await sql`INSERT INTO public.asset_health_step ("healthId", "assetId", step, outcome, undo)
      SELECT h.id, h."assetId", 'asked-icloud', ${outcome}, NULL FROM public.asset_health h
      WHERE h."assetId" = ${resource.assetId}::uuid AND h.category IN ('missing', 'corrupt')
        AND h."resolvedAt" IS NULL AND h."dismissedAt" IS NULL`.execute(db);
  }
  async startRun(connection: ICloudConnection): Promise<void> {
    await this.active(async (db) => {
      await sql`SELECT id FROM public.icloud_connection WHERE id = ${connection.id}::uuid FOR NO KEY UPDATE`.execute(
        db,
      );
      const created = await sql`INSERT INTO public.icloud_run ("connectionId", "ownerId", status)
        SELECT ${connection.id}::uuid, ${connection.ownerId}::uuid, 'running'
        WHERE NOT EXISTS (SELECT 1 FROM public.icloud_run WHERE "connectionId" = ${connection.id}::uuid AND status IN ('running','queued')) RETURNING id`.execute(
        db,
      );
      // FL-1685: a fresh pass starts after a listing that finished. A run that stopped partway through listing
      // (failed, cancelled, the server restarted) leaves its checkpoints, and the next run carries on from them,
      // unless the listing has not moved for a day: its cursors may be stale by then.
      // ponytail: one day is a guess at how long Apple's continuation markers stay usable; tune it if they don't.
      const { rows: fresh } = await sql<{ fresh: boolean }>`SELECT
          NOT EXISTS (SELECT 1 FROM public.icloud_checkpoint WHERE "connectionId"=${connection.id}::uuid AND scope='inventory-complete' AND complete)
          AND EXISTS (SELECT 1 FROM public.icloud_checkpoint WHERE "connectionId"=${connection.id}::uuid AND "updatedAt" > now() - interval '1 day')
          AS fresh`.execute(db);
      if (created.rows.length > 0 && !fresh[0]?.fresh) {
        // A library's photos are listed in full once. After that Apple's change feed (its token is kept) brings
        // what was added, changed or deleted: listing a library of hundreds of thousands again on every run is
        // thousands of requests to Apple and a rewrite of every stored record. Albums, kinds and what to
        // download are still worked out afresh each run. A sign-in, a settings change, an expired change token
        // and "look through iCloud again" drop every checkpoint, so they list in full.
        // FL-1954: likewise a library's albums and what is in them, listed in full at most a week ago: the change
        // feed brings album and photo-in-album changes since. The weekly full listing brings back albums and photos
        // the feed missed or could not place, at one request an album, which a weekly sync can afford and an
        // hourly one should not. It does not notice an album deleted in iCloud: only the feed reports those.
        // A page completed empty because the bridge could not list it is not kept.
        const changeToken = (libraryKey: RawBuilder<unknown>) => sql`EXISTS (SELECT 1 FROM public.icloud_checkpoint t
          WHERE t."connectionId"=c."connectionId" AND t.scope='changes:' || ${libraryKey} AND t.cursor IS NOT NULL
            AND t.cursor <> 'null'::jsonb)`;
        const albumLibrary = sql`split_part(c.scope, ':', 2)`;
        await sql`DELETE FROM public.icloud_checkpoint c WHERE c."connectionId"=${connection.id}::uuid AND c.scope NOT LIKE 'changes:%'
          AND NOT (c.scope LIKE 'assets:%' AND c.complete AND ${changeToken(sql`substr(c.scope, 8)`)})
          AND NOT ((c.scope LIKE 'albums:%' OR c.scope LIKE 'memberships:%') AND c.complete AND ${changeToken(albumLibrary)}
            AND c.cursor IS DISTINCT FROM ${UNSUPPORTED_PAGE}::jsonb
            AND EXISTS (SELECT 1 FROM public.icloud_checkpoint a WHERE a."connectionId"=c."connectionId"
              AND a.scope='albums:' || ${albumLibrary} AND a.complete AND a."updatedAt" > now() - interval '7 days'))`.execute(
          db,
        );
        await sql`UPDATE public.icloud_checkpoint SET complete=false
          WHERE "connectionId"=${connection.id}::uuid AND scope NOT LIKE 'assets:%' AND scope NOT LIKE 'albums:%'
            AND scope NOT LIKE 'memberships:%'`.execute(db);
        // A finished item is checked again only when its library photo is gone, in the trash, offline, external or
        // has an open file problem. Putting every finished item back made a whole imported library read as waiting
        // to download, and read every file again, on each run; a changed iCloud original is caught by the listing.
        // An item iCloud no longer lists is never claimed, so it is left as it is.
        await sql`UPDATE public.icloud_resource r SET status='pending',"expectedTarget"=NULL,"promotedPath"=NULL,
            attempts=0,"nextAttemptAt"=NULL,"lastError"=NULL,"stagingPath"=NULL
          WHERE r."connectionId"=${connection.id}::uuid AND r.status='finalized' AND r."auditRequestId" IS NULL
            AND coalesce((r.source->>'current')::boolean,true)
            AND (${hasOpenFileProblem} OR NOT ${hasUsablePhoto}) AND NOT ${liveICloudSuccessor('r')}`.execute(db);
      }
      if (created.rows.length > 0) {
        // FL-1956: a Shared Album skipped as unreadable is asked again by every new run, a resumed one included;
        // its change feed keeps its cursor. The list of libraries and Shared Albums is asked again too: it is a page
        // or two, the other cursors are per library, and a library whose first full listing never finishes kept
        // the one from before the server asked for Shared Albums, so they never came in.
        await sql`DELETE FROM public.icloud_checkpoint WHERE "connectionId"=${connection.id}::uuid
          AND (scope LIKE 'skipped:%' OR scope='libraries')`.execute(db);
        // Runs before this one put every finished item back in line to be checked, and a run that stopped left a
        // whole imported library waiting. Such an item is exactly as its last run finished it (nothing failed,
        // nothing staged, nobody asked for it again) and its library photo is fine, so it is finished.
        // `updatedAt` stays: it orders the recent list. A finished download keeps the path it was staged at, so
        // that is no sign of work in hand; a reservation or a lease is.
        await sql`UPDATE public.icloud_resource r SET status='finalized',attempts=0,"nextAttemptAt"=NULL,"stagingPath"=NULL
          WHERE r."connectionId"=${connection.id}::uuid AND r.status='pending' AND r."auditRequestId" IS NULL
            AND r."lastError" IS NULL AND r."leaseToken" IS NULL AND r."reservedBytes"=0
            AND r."expectedTarget" IS NULL AND r."promotedPath" IS NULL AND r."pendingJobs"='[]'::jsonb
            AND r."assetId" IS NOT NULL AND r.sha256 IS NOT NULL
            AND r.verification->>'outcome' IN ('imported','reused','repaired-missing','repaired-corrupt')
            AND NOT coalesce(r.verification ? 'auditValidationInputs',false)
            AND NOT coalesce((r.source->>'repairRequested')::boolean,false)
            AND ((${hasUsablePhoto} AND NOT ${hasOpenFileProblem}) OR ${liveICloudSuccessor('r')})`.execute(db);
        // FL-1958: a copy a duplicate merge put in the trash, or that went for good with it, is handled while the
        // photo kept in its place is live; its iCloud changes go there. It is neither kept-trashed nor for review.
        await sql`UPDATE public.icloud_resource r SET status='finalized',attempts=0,"lastError"=NULL,"nextAttemptAt"=NULL
          WHERE r."connectionId"=${connection.id}::uuid AND r."auditRequestId" IS NULL AND r."leaseToken" IS NULL
            AND r."stagingPath" IS NULL AND r."reservedBytes"=0
            AND (r.status='preserve-trashed' OR (r.status='needs-review' AND r."lastError"='mapped_asset_identity_changed'))
            AND r.verification->>'outcome' IN ('imported','reused','repaired-missing','repaired-corrupt')
            AND ${liveICloudSuccessor('r')}`.execute(db);
        // FL-1472: an item that failed or waits for review is tried again while its library photo is missing or
        // damaged; the run checks it as it did the first time
        await sql`UPDATE public.icloud_resource r SET status='pending',attempts=0,"nextAttemptAt"=NULL
          WHERE r."connectionId"=${connection.id}::uuid AND r.status IN ('failed','needs-review') AND r."auditRequestId" IS NULL
            AND (r.status <> 'needs-review' OR r."stagingPath" IS NULL)
            AND NOT coalesce(r.verification ? 'auditValidationInputs',false) AND ${hasOpenFileProblem}
            AND NOT ${liveICloudSuccessor('r')}`.execute(db);
        // Items held back for a reason that no longer holds photos back.
        await sql`UPDATE public.icloud_resource r SET status='pending',attempts=0,"lastError"=NULL,"nextAttemptAt"=NULL
          WHERE r."connectionId"=${connection.id}::uuid AND r.status='needs-review' AND r."auditRequestId" IS NULL
            AND r."stagingPath" IS NULL AND r."lastError" = ANY(${ICLOUD_RELEASED_REVIEW_REASONS}::text[])
            AND NOT coalesce(r.verification ? 'auditValidationInputs',false)`.execute(db);
        // FL-2260: large files (>= 10 GB) no longer count against the staging byte budget, so any that
        // previously failed as staging_resource_too_large are retried automatically on the next run.
        await sql`UPDATE public.icloud_resource r SET status='pending',attempts=0,"lastError"=NULL,"nextAttemptAt"=NULL
          WHERE r."connectionId"=${connection.id}::uuid AND r.status='failed' AND r."auditRequestId" IS NULL
            AND r."stagingPath" IS NULL AND r."lastError"='staging_resource_too_large'
            AND r."expectedSize">=${ICLOUD_STAGING_EXEMPT_BYTES}
            AND NOT coalesce(r.verification ? 'auditValidationInputs',false)`.execute(db);
      }
    });
  }
  async counts(connectionId: string): Promise<Record<string, number>> {
    // One round trip, single scan of icloud_resource and single full scan of icloud_record.
    // FL-1955: library totals are shown only once every expected library has its counts checkpoint.
    const { rows } = await sql<{
      grouped: Array<{ status: string; outcome: string | null; count: number }> | string;
      logicalAssets: number;
      discovered: number;
      staged: number;
      stagingBytes: number;
      retainedStagingBytes: number;
      metadata_updated: number;
      album_updated: number;
      source_removed: number;
      unsupported: number;
      review: number;
      libraries: number;
      counted: number;
      photos: number;
      videos: number;
      hidden: number;
      found: number;
      here: number;
      listing: boolean;
    }>`WITH expected AS (
        SELECT l."recordId" AS key, k.cursor
        FROM public.icloud_record l
        JOIN public.icloud_connection c ON c.id = l."connectionId"
        LEFT JOIN public.icloud_checkpoint k ON k."connectionId" = l."connectionId" AND k.scope = 'counts:' || l."recordId"
        WHERE l."connectionId" = ${connectionId}::uuid AND l."recordType" = 'Library' AND NOT l.deleted
          AND NOT (jsonb_typeof(c.config->'albums') = 'array' AND jsonb_array_length(c.config->'albums') > 0)
          AND (jsonb_typeof(c.config->'libraries') IS DISTINCT FROM 'array' OR jsonb_array_length(c.config->'libraries') = 0
            OR c.config->'libraries' ? l."recordId")
      ),
      expected_summary AS (
        SELECT
          count(*)::int AS libraries,
          count(*) FILTER (WHERE jsonb_typeof(cursor) = 'object')::int AS counted,
          coalesce(sum((cursor->>'photos')::bigint), 0)::float8 AS photos,
          coalesce(sum((cursor->>'videos')::bigint), 0)::float8 AS videos,
          coalesce(sum((cursor->>'hidden')::bigint), 0)::float8 AS hidden
        FROM expected
      ),
      record_agg AS (
        SELECT
          count(*) FILTER (WHERE "recordType" = 'CPLAsset')::int AS discovered,
          count(*) FILTER (WHERE "recordType" = 'CPLAsset' AND NOT deleted AND "libraryKey" IN (SELECT key FROM expected))::int AS found
        FROM public.icloud_record
        WHERE "connectionId" = ${connectionId}::uuid
      ),
      -- on its own index: in the scan above it would unpack the stored fields of every record
      unsupported_records AS (
        SELECT count(*)::int AS unsupported FROM public.icloud_record
        WHERE "connectionId" = ${connectionId}::uuid AND fields ? '__icloudUnsupported' AND NOT deleted
      ),
      res AS MATERIALIZED (
        SELECT
          r."libraryKey",
          r."sourceAssetId",
          r.status,
          r.verification->>'outcome' AS outcome,
          r."auditRequestId" IS NULL AS non_audit,
          coalesce(d.current, true) AS is_current,
          (r."stagingPath" IS NOT NULL AND r."reservedBytes" > 0) AS is_staged,
          r."reservedBytes",
          CASE WHEN r."auditRequestId" IS NULL
            AND coalesce(d.current, true)
            AND d._sync#>>'{metadata,status}' = 'applied'
            THEN r."assetId" END AS meta_asset_id,
          CASE WHEN r."auditRequestId" IS NULL
            AND coalesce(d."sourceDisappeared", false)
            AND r."assetId" IS NOT NULL
            AND EXISTS (SELECT 1 FROM public.asset a WHERE a.id = r."assetId" AND a."ownerId" = r."ownerId" AND a."deletedAt" IS NULL)
            THEN r."assetId" END AS removed_asset_id,
          (r."auditRequestId" IS NULL
            AND r.role <> 'motion'
            AND coalesce(d.current, true)
            AND NOT coalesce(r.verification ? 'auditValidationInputs', false)
            AND (r.status = 'needs-review' OR d._sync#>>'{metadata,status}' = 'needs-review'
              OR d._sync#>>'{relations,status}' = 'needs-review')
            AND coalesce(
              CASE WHEN r.status = 'needs-review' THEN r."lastError"
                WHEN d._sync#>>'{relations,status}' = 'needs-review' THEN d._sync#>>'{relations,reason}'
                ELSE d._sync#>>'{metadata,reason}' END,
              'unknown'
            ) <> ALL(${ICLOUD_RELEASED_REVIEW_REASONS}::text[])
            AND NOT coalesce(
              d._sync#>'{acceptedReasons}' ? coalesce(
                CASE WHEN r.status = 'needs-review' THEN r."lastError"
                  WHEN d._sync#>>'{relations,status}' = 'needs-review' THEN d._sync#>>'{relations,reason}'
                  ELSE d._sync#>>'{metadata,reason}' END,
                'unknown'
              ),
              false
            )
          ) AS needs_review
        FROM public.icloud_resource r
        -- the stored details are large: unpack them once a row, not once per value read
        CROSS JOIN LATERAL jsonb_to_record(r.source) AS d(current boolean, "sourceDisappeared" boolean, _sync jsonb)
        WHERE r."connectionId" = ${connectionId}::uuid
      ),
      by_status AS (
        SELECT status, outcome, count(*)::int AS count
        FROM res WHERE non_audit
        GROUP BY 1, 2
      ),
      by_asset AS (
        SELECT
          count(*)::int AS logical_assets,
          count(*) FILTER (WHERE has_review)::int AS review_count,
          count(*) FILTER (WHERE in_expected AND has_current AND all_current_finalized)::int AS here_count
        FROM (
          SELECT
            "libraryKey",
            "sourceAssetId",
            bool_or(needs_review) AS has_review,
            ("libraryKey" IN (SELECT key FROM expected)) AS in_expected,
            bool_or(is_current) AS has_current,
            bool_and(status = 'finalized') FILTER (WHERE is_current) AS all_current_finalized
          FROM res
          WHERE non_audit
          GROUP BY "libraryKey", "sourceAssetId"
        ) a
      ),
      res_summary AS (
        SELECT
          count(*) FILTER (WHERE is_staged)::int AS staged,
          coalesce(sum("reservedBytes"), 0)::float8 AS "stagingBytes",
          coalesce(sum("reservedBytes") FILTER (WHERE NOT is_current), 0)::float8 AS "retainedStagingBytes",
          count(DISTINCT meta_asset_id)::int AS metadata_updated,
          count(DISTINCT removed_asset_id)::int AS source_removed
        FROM res
      )
      SELECT
        (SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'outcome', outcome, 'count', count)), '[]'::jsonb) FROM by_status) AS grouped,
        ba.logical_assets AS "logicalAssets",
        ra.discovered,
        rs.staged,
        rs."stagingBytes",
        rs."retainedStagingBytes",
        rs.metadata_updated,
        (SELECT count(*)::int FROM public.icloud_album WHERE "connectionId" = ${connectionId}::uuid AND "libraryKey" <> '' AND "albumId" IS NOT NULL) AS album_updated,
        rs.source_removed,
        ur.unsupported,
        ba.review_count AS review,
        es.libraries,
        es.counted,
        es.photos,
        es.videos,
        es.hidden,
        ra.found,
        ba.here_count AS here,
        EXISTS (
          SELECT 1 FROM expected e
          WHERE NOT EXISTS (
            SELECT 1 FROM public.icloud_checkpoint k
            WHERE k."connectionId" = ${connectionId}::uuid AND k.scope = 'assets:' || e.key AND k.complete
          )
        ) AS listing
      FROM expected_summary es, record_agg ra, unsupported_records ur, by_asset ba, res_summary rs`.execute(this.db);
    const row = rows[0];
    const grouped: Array<{ status: string; outcome: string | null; count: number }> =
      typeof row?.grouped === 'string' ? JSON.parse(row.grouped) : (row?.grouped ?? []);
    const tally = (key: 'status' | 'outcome') => {
      const totals = new Map<string, number>();
      for (const item of grouped) {
        const name = item[key];
        if (name !== null) {
          totals.set(name, (totals.get(name) ?? 0) + item.count);
        }
      }
      return [...totals].map(([name, count]) => ({ [key]: name, count }));
    };
    const resourceRows = tally('status') as { status: string; count: number }[];
    const outcomes = tally('outcome') as { outcome: string; count: number }[];
    const counted = !!row && row.libraries > 0 && row.counted === row.libraries;
    return {
      ...(counted && {
        libraryPhotos: row.photos,
        libraryVideos: row.videos,
        libraryHidden: row.hidden,
        libraryItemsFound: row.found,
        libraryItemsHere: row.here,
        libraryListing: row.listing ? 1 : 0,
      }),
      ...Object.fromEntries(resourceRows.map(({ status, count }) => [status, count])),
      ...Object.fromEntries(outcomes.map(({ outcome, count }) => [outcome, count])),
      logicalAssets: row?.logicalAssets ?? 0,
      discoveredLogicalAssets: row?.discovered ?? 0,
      staged: row?.staged ?? 0,
      stagingBytes: row?.stagingBytes ?? 0,
      retainedStagingBytes: row?.retainedStagingBytes ?? 0,
      metadata_updated: row?.metadata_updated ?? 0,
      album_updated: row?.album_updated ?? 0,
      // deleted in iCloud and kept here: a sync never removes local media (FL-68)
      source_removed: row?.source_removed ?? 0,
      // photos, each once, the same ones the review page lists
      'needs-review': row?.review ?? 0,
      unsupported: (resourceRows.find(({ status }) => status === 'unsupported')?.count ?? 0) + (row?.unsupported ?? 0),
      resources: resourceRows.reduce((sum, item) => sum + item.count, 0),
    };
  }
  async checkpoints(
    connectionId: string,
    transaction?: Kysely<DB>,
  ): Promise<Map<string, { cursor: unknown; complete: boolean; snapshotId: string }>> {
    const { rows } = await sql<{
      scope: string;
      cursor: unknown;
      complete: boolean;
      snapshotId: string;
    }>`SELECT scope, cursor, complete, "snapshotId" FROM public.icloud_checkpoint
      WHERE "connectionId" = ${connectionId}::uuid`.execute(transaction ?? this.db);
    return new Map(rows.map(({ scope, cursor, complete, snapshotId }) => [scope, { cursor, complete, snapshotId }]));
  }
  async checkpoint(
    connectionId: string,
    scope: string,
    transaction?: Kysely<DB>,
  ): Promise<
    | {
        cursor: unknown;
        complete: boolean;
        snapshotId: string;
      }
    | undefined
  > {
    return await sql<{
      cursor: unknown;
      complete: boolean;
      snapshotId: string;
    }>`SELECT cursor, complete, "snapshotId" FROM public.icloud_checkpoint
      WHERE "connectionId" = ${connectionId}::uuid AND scope = ${scope}`
      .execute(transaction ?? this.db)
      .then((result) => result.rows[0]);
  }
  async savePage(
    connectionId: string,
    scope: string,
    libraryKey: string,
    records: ICloudRecord[],
    cursor: unknown,
    complete: boolean,
    transaction?: Kysely<DB>,
  ): Promise<void> {
    if (records.length > 1000) {
      throw new Error('icloud_page_too_large');
    }
    await this.active(async (db) => {
      const checkpoint = await this.checkpoint(connectionId, scope, db);
      const snapshotId = checkpoint?.snapshotId ?? randomUUID();
      // One statement for the page, not one a record: the listing holds the connection's row lock while it saves,
      // and a page of 200 records took hundreds of round trips. On a busy server that was over a minute a page
      // with the lock held, long enough to time out everything else that needs the connection.
      const rows = new Map<string, Record<string, unknown>>();
      const tombstones = new Map<string, { recordId: string; revision: string | null }>();
      const gone = new Set<string>();
      const isChangeFeed = scope.startsWith('changes:');
      for (const record of records) {
        if (!record.recordName || (!record.recordType && !record.deleted)) {
          throw new Error('icloud_record_invalid');
        }
        const master = record.fields?.masterRef as
          | {
              value?: {
                recordName?: string;
              };
            }
          | undefined;
        // A photo moved to Recently Deleted comes down the change feed as a live record marked deleted. A full
        // listing never includes it, so it is gone from iCloud the same way a record that stopped being listed is.
        const trashed = (record.fields?.isDeleted as { value?: unknown } | undefined)?.value;
        const deleted =
          record.deleted === true ||
          ((record.recordType ?? 'CPLAsset') === 'CPLAsset' && (trashed === 1 || trashed === true));
        if (deleted) {
          gone.add(record.recordName);
        }
        if (isChangeFeed) {
          const priorType = rows.get(record.recordName)?.recordType;
          const effectiveType = record.recordType ?? priorType;
          // The change feed carries every record type in the zone (CPLFaceCrop, CPLPerson, CPLMemory,
          // CPLContainerRelation, CPLAlbum, etc.). Albums and relations are handled by saveAlbumChanges;
          // icloud_record only needs CPLAsset and CPLMaster so it does not bloat with hundreds of thousands
          // of unrelated CloudKit records.
          if (effectiveType && effectiveType !== 'CPLAsset' && effectiveType !== 'CPLMaster') {
            continue;
          }
          if (deleted && !effectiveType) {
            tombstones.set(record.recordName, {
              recordId: record.recordName,
              revision: record.recordChangeTag ?? null,
            });
            continue;
          }
        }
        // a record listed twice on one page: the later copy wins, as it did when each was written in turn,
        // and a deletion keeps the type the earlier copy gave it
        rows.set(record.recordName, {
          recordId: record.recordName,
          recordType: (deleted && rows.get(record.recordName)?.recordType) || (record.recordType ?? 'CPLAsset'),
          revision: record.recordChangeTag ?? null,
          masterId: master?.value?.recordName ?? null,
          fields: sanitizeICloudFields({
            ...record.fields,
            ...((scope.startsWith('assets:') || scope === 'libraries') && { __icloudSnapshot: snapshotId }),
          }),
          deleted,
        });
        tombstones.delete(record.recordName);
      }
      if (rows.size > 0) {
        await sql`INSERT INTO public.icloud_record ("connectionId", "libraryKey", "recordId", "recordType", revision, "masterId", fields, deleted)
          SELECT ${connectionId}::uuid, ${libraryKey}, x."recordId", x."recordType", x.revision, x."masterId", x.fields, x.deleted
          FROM jsonb_to_recordset(${JSON.stringify(rows.values().toArray())}::text::jsonb)
            AS x("recordId" text, "recordType" text, revision text, "masterId" text, fields jsonb, deleted boolean)
          ON CONFLICT ("connectionId", "libraryKey", "recordId") DO UPDATE SET revision = excluded.revision, "masterId" = excluded."masterId",
            "recordType" = CASE WHEN excluded.deleted THEN public.icloud_record."recordType" ELSE excluded."recordType" END, fields = excluded.fields, deleted = excluded.deleted, "updatedAt" = now()`.execute(
          db,
        );
      }
      if (tombstones.size > 0) {
        await sql`UPDATE public.icloud_record r
          SET deleted = true, revision = coalesce(x.revision, r.revision), "updatedAt" = now()
          FROM jsonb_to_recordset(${JSON.stringify(tombstones.values().toArray())}::text::jsonb)
            AS x("recordId" text, revision text)
          WHERE r."connectionId" = ${connectionId}::uuid AND r."libraryKey" = ${libraryKey}
            AND r."recordId" = x."recordId" AND NOT r.deleted`.execute(db);
      }
      if (gone.size > 0) {
        await sql`UPDATE public.icloud_resource SET source=source || '{"current":false,"sourceDisappeared":true}'::jsonb
          WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${libraryKey} AND "sourceAssetId" = ANY(${[...gone]}::text[]) AND "auditRequestId" IS NULL`.execute(
          db,
        );
      }
      if (complete && scope === 'libraries') {
        // FL-1685: a library this listing did not see is gone (another Apple Account signed in, a shared library
        // left), so the run no longer lists it. Shared Albums (FL-1956) have their own rule: sweepCollections.
        await sql`UPDATE public.icloud_record SET deleted=true WHERE "connectionId"=${connectionId}::uuid AND "recordType"='Library'
          AND fields->>'__icloudSnapshot' IS DISTINCT FROM ${snapshotId}`.execute(db);
      }
      if (complete && scope.startsWith('assets:')) {
        // FL-1893: a record this listing did not see is only a suspect. The listing walks by rank, so a photo
        // removed ahead of the rank while it ran shifts the rest and one is skipped. `missingRecords` hands the
        // suspects to a lookup, and only Apple's answer marks one gone (`settleMissing`).
        await sql`UPDATE public.icloud_record SET fields=fields || '{"__icloudMissing":true}'::jsonb
          WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${libraryKey} AND NOT deleted
            AND "recordType" IN ('CPLAsset','CPLMaster') AND fields->>'__icloudSnapshot' IS DISTINCT FROM ${snapshotId}`.execute(
          db,
        );
      }
      await sql`INSERT INTO public.icloud_checkpoint ("connectionId", scope, cursor, complete, "snapshotId")
        VALUES (${connectionId}::uuid, ${scope}, ${cursor ?? null}::jsonb, ${complete}, ${snapshotId}::uuid)
        ON CONFLICT ("connectionId", scope) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete, "updatedAt" = now()`.execute(
        db,
      );
    }, transaction);
  }
  /** FL-1893: up to 100 records a finished listing did not see, still waiting for Apple's answer. */
  async missingRecords(connectionId: string, libraryKey: string, transaction?: Kysely<DB>): Promise<string[]> {
    const { rows } = await sql<{ recordId: string }>`SELECT "recordId" FROM public.icloud_record
      WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${libraryKey} AND NOT deleted AND fields ? '__icloudMissing'
      ORDER BY "recordId" LIMIT 100`.execute(transaction ?? this.db);
    return rows.map(({ recordId }) => recordId);
  }
  /**
   * FL-1893: settles the asked suspects. Those Apple says are gone (not found, or in Recently Deleted) are marked
   * deleted and their items "deleted in iCloud"; every other answer keeps the record as it was.
   */
  async settleMissing(
    connectionId: string,
    libraryKey: string,
    asked: string[],
    gone: string[],
    transaction?: Kysely<DB>,
  ): Promise<void> {
    await this.active(async (db) => {
      await sql`UPDATE public.icloud_record SET fields=fields - '__icloudMissing',
          deleted=deleted OR "recordId" = ANY(${gone}::text[]), "updatedAt"=now()
        WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${libraryKey} AND "recordId" = ANY(${asked}::text[])`.execute(
        db,
      );
      if (gone.length > 0) {
        await sql`UPDATE public.icloud_resource SET source=source || '{"current":false,"sourceDisappeared":true}'::jsonb
          WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${libraryKey} AND "auditRequestId" IS NULL
            AND "sourceAssetId" = ANY(${gone}::text[])`.execute(db);
      }
    }, transaction);
  }
  /** FL-1685: drop the listing's checkpoints, so the next run lists the library from the start. */
  async forgetListing(connectionId: string, transaction?: Kysely<DB>): Promise<void> {
    await this.active(async (db) => {
      await sql`DELETE FROM public.icloud_checkpoint WHERE "connectionId" = ${connectionId}::uuid`.execute(db);
    }, transaction);
  }
  async resetInventory(connectionId: string, transaction?: Kysely<DB>): Promise<void> {
    await this.active(async (db) => {
      await sql`DELETE FROM public.icloud_checkpoint WHERE "connectionId" = ${connectionId}::uuid`.execute(db);
      await this.retryFailures(connectionId, db);
      await sql`UPDATE public.icloud_resource SET status = 'pending', "attempts" = 0, "nextAttemptAt" = NULL
        WHERE "connectionId" = ${connectionId}::uuid AND "auditRequestId" IS NULL AND status IN ('retry','failed')`.execute(
        db,
      );
    }, transaction);
  }
  async claim(connectionId: string, maximumBytes: number): Promise<ICloudResource | undefined> {
    return (await this.claimBatch(connectionId, maximumBytes, 1))[0];
  }
  /**
   * Claim up to `limit` resources in one transaction under a single advisory lock and usage scan.
   * Skips head-of-line items that exceed the remaining staging budget (when smaller items still fit)
   * so one large video never stalls all other download slots.
   */
  async claimBatch(connectionId: string, maximumBytes: number, limit: number): Promise<ICloudResource[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      return [];
    }
    return this.active(async (db) => {
      // This connection first: waiting for it under the lock below would stop every account's downloads (FL-2202).
      const connection =
        await sql<ICloudConnection>`SELECT * FROM public.icloud_connection WHERE id=${connectionId}::uuid FOR SHARE`
          .execute(db)
          .then(({ rows }) => rows[0]);
      if (!connection || connection.state !== 'connected') {
        return [];
      }
      // Admission and disk reservation share one lock across accounts and workers.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('icloud-staging-reservations',0))`.execute(db);
      // Repair reservations leaked by earlier workers only when no staged file remains.
      await sql`UPDATE public.icloud_resource SET "reservedBytes"=0 WHERE "reservedBytes">0
        AND "leaseToken" IS NULL AND "stagingPath" IS NULL AND "auditRequestId" IS NULL
        AND NOT coalesce(verification ? 'auditValidationInputs',false)
        AND status IN ('needs-review','preserve-trashed','unsupported','failed')`.execute(db);

      const claimable = sql`"connectionId"=${connectionId}::uuid AND "auditRequestId" IS NULL
          AND NOT coalesce(verification ? 'auditValidationInputs',false)
          AND (status='committed' OR coalesce((source->>'current')::boolean,true))
          -- FL-1956: an ended Shared Album stops syncing; its zone holds only its own photos, and seeing it again
          -- makes it live, so its downloads resume. Committed work still finishes.
          AND (status='committed' OR NOT EXISTS (SELECT 1 FROM public.icloud_album e
            WHERE e."connectionId"=${connectionId}::uuid AND e."libraryKey"=public.icloud_resource."libraryKey"
              AND e."sourceId"=${COLLECTION_ALBUM} AND e.source->>'sharedCollection'='ended'))
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt"<now())`;

      const claimed: ICloudResource[] = [];
      // Committed outbox/finalization only releases storage; reduced or malformed budgets must
      // never prevent its lease from being recovered after a crash.
      const committedCandidates =
        await sql<ICloudResource>`SELECT *,"expectedSize"::float8 AS "expectedSize" FROM public.icloud_resource
        WHERE ${claimable} AND status = 'committed' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt"<=now())
        ORDER BY "connectionId", CASE WHEN status='committed' THEN 0 ELSE 1 END, "createdAt", id FOR UPDATE SKIP LOCKED LIMIT ${limit}`
          .execute(db)
          .then(({ rows }) => rows);
      if (committedCandidates.length > 0) {
        const leases = committedCandidates.map((item) => ({ id: item.id, leaseToken: randomUUID() }));
        const leasedCommitted = await sql<ICloudResource>`UPDATE public.icloud_resource r
          SET "leaseToken"=x."leaseToken"::uuid,"leaseExpiresAt"=now()+interval '30 minutes',"updatedAt"=now()
          FROM jsonb_to_recordset(${JSON.stringify(leases)}::text::jsonb) AS x(id uuid, "leaseToken" text)
          WHERE r.id = x.id RETURNING r.*, r."expectedSize"::float8 AS "expectedSize"`
          .execute(db)
          .then(({ rows }) => rows);
        claimed.push(...leasedCommitted);
      }
      const remaining = limit - claimed.length;
      if (remaining <= 0) {
        return claimed;
      }

      const maxConcurrency = Number(process.env.FRAMELEAF_ICLOUD_MAX_CONCURRENCY || ICLOUD_MAX_CONCURRENCY);
      const maxStagingBytes = Number(
        process.env.FRAMELEAF_ICLOUD_MAX_STAGING_BYTES || ICLOUD_DEFAULT_MAX_STAGING_BYTES,
      );
      // Match service configuration validation: malformed administrator limits deny
      // new admission. Already committed cleanup above must remain recoverable.
      if (
        !Number.isSafeInteger(maxConcurrency) ||
        maxConcurrency <= 0 ||
        !Number.isSafeInteger(maxStagingBytes) ||
        maxStagingBytes <= 0
      ) {
        return claimed;
      }
      // Zero-byte rows without a lease contribute to none of these aggregates.
      // Keep every charged row (including expired/noncurrent recovery) and every lease in a single scan.
      // Current 10 GB+ files are exempt from the staging byte budget (still counted in active/activeLarge
      // concurrency and guarded by OS free-space checks), while retained non-current rows always stay counted.
      const usage = await sql<{
        bytes: number;
        active: number;
        activeLarge: number;
        retained: number;
        globalBytes: number;
        globalActive: number;
        globalRetained: number;
      }>`SELECT
        coalesce(sum("reservedBytes") FILTER(WHERE "connectionId"=${connectionId}::uuid AND ("expectedSize"<${ICLOUD_STAGING_EXEMPT_BYTES} OR NOT coalesce((source->>'current')::boolean,true))),0)::float8 AS bytes,
        count(*) FILTER(WHERE "connectionId"=${connectionId}::uuid AND "leaseExpiresAt">now())::int AS active,
        count(*) FILTER(WHERE "connectionId"=${connectionId}::uuid AND "leaseExpiresAt">now() AND "expectedSize">=${ICLOUD_LARGE_FILE_BYTES})::int AS "activeLarge",
        coalesce(sum("reservedBytes") FILTER(WHERE "connectionId"=${connectionId}::uuid AND NOT coalesce((source->>'current')::boolean,true)),0)::float8 AS retained,
        coalesce(sum("reservedBytes") FILTER(WHERE "expectedSize"<${ICLOUD_STAGING_EXEMPT_BYTES} OR NOT coalesce((source->>'current')::boolean,true)),0)::float8 AS "globalBytes",
        count(*) FILTER(WHERE "leaseExpiresAt">now())::int AS "globalActive",
        coalesce(sum("reservedBytes") FILTER(WHERE NOT coalesce((source->>'current')::boolean,true)),0)::float8 AS "globalRetained"
        FROM public.icloud_resource WHERE status NOT IN ('finalized','removed')
        AND ("reservedBytes">0 OR "leaseExpiresAt" IS NOT NULL)`
        .execute(db)
        .then(({ rows }) => rows[0]);
      const used = {
        bytes: usage.bytes,
        active: usage.active,
        activeLarge: usage.activeLarge,
        retained: usage.retained,
      };
      const global = { bytes: usage.globalBytes, active: usage.globalActive, retained: usage.globalRetained };
      const slots = Math.min(remaining, connection.config.concurrency - used.active, maxConcurrency - global.active);
      if (slots <= 0) {
        return claimed;
      }

      // Fetch Library care repair requests first, then regular queue items in index order.
      // Scan a bounded window beyond `slots` so an oversized video at the head of the queue or rejected
      // edit-limit rows do not prevent smaller photos behind them from filling the available slots.
      // When the per-connection large-file concurrency cap is already full, exclude 1 GiB+ rows in SQL
      // before LIMIT so a prefix of large videos cannot starve smaller photos behind them.
      const windowSize = Math.min(200, Math.max(slots * 2, 50));
      const fetchCandidates = async (smallOnly: boolean, limitCount: number): Promise<ICloudResource[]> => {
        const sizeFilter = smallOnly ? sql` AND "expectedSize" < ${ICLOUD_LARGE_FILE_BYTES}` : sql``;
        const asked =
          await sql<ICloudResource>`SELECT *,"expectedSize"::float8 AS "expectedSize" FROM public.icloud_resource
          WHERE ${claimable} AND status IN ('pending','retry') AND "nextAttemptAt"=${ICLOUD_ASKED_AT}
          AND coalesce((source->>'repairRequested')::boolean,false)${sizeFilter}
          ORDER BY "nextAttemptAt",id FOR UPDATE SKIP LOCKED LIMIT ${limitCount}`
            .execute(db)
            .then(({ rows }) => rows);
        const regularSort =
          connection.config.syncOrder === 'newest-first'
            ? sql`source->>'fileCreatedAt' DESC NULLS LAST,"createdAt" DESC`
            : sql`"createdAt"`;
        const regular =
          await sql<ICloudResource>`SELECT *,"expectedSize"::float8 AS "expectedSize" FROM public.icloud_resource
          WHERE ${claimable} AND status IN ('pending','retry','staging','validated','promoted')
          AND ("nextAttemptAt" IS NULL OR "nextAttemptAt"<=now())${sizeFilter}
          ORDER BY "connectionId",CASE WHEN status='committed' THEN 0 ELSE 1 END,${regularSort},id FOR UPDATE SKIP LOCKED LIMIT ${limitCount}`
            .execute(db)
            .then(({ rows }) => rows);
        return [...asked, ...regular];
      };

      const seen = new Set<string>();
      const candidates: ICloudResource[] = [];
      const largeCapReachedAtStart = used.activeLarge >= ICLOUD_LARGE_FILE_CONCURRENCY;
      for (const row of await fetchCandidates(largeCapReachedAtStart, windowSize)) {
        if (!seen.has(row.id)) {
          seen.add(row.id);
          candidates.push(row);
        }
      }

      const toLease: Array<{ id: string; leaseToken: string }> = [];
      const editLimitIds: string[] = [];
      const emptyIds: string[] = [];
      const tooLargeIds: string[] = [];
      const retainedEditsCache = new Map<string, Set<string>>();
      let skippedLarge = false;

      const evaluate = async (rows: ICloudResource[]): Promise<boolean> => {
        for (const candidate of rows) {
          if (toLease.length >= slots) {
            return true;
          }
          let knownFingerprints: Set<string> | undefined;
          if (candidate.role === 'edited-image' || candidate.role === 'edited-video') {
            const familyKey = `${candidate.libraryKey}\n${candidate.sourceAssetId}`;
            knownFingerprints = retainedEditsCache.get(familyKey);
            if (!knownFingerprints) {
              const { rows: editRows } = await sql<{ fingerprint: string }>`SELECT DISTINCT r.fingerprint
                FROM public.icloud_resource r WHERE r."connectionId"=${connectionId}::uuid AND r."ownerId"=${connection.ownerId}::uuid AND r."auditRequestId" IS NULL
                  AND r."libraryKey"=${candidate.libraryKey} AND r."sourceAssetId"=${candidate.sourceAssetId} AND r.role IN ('edited-image','edited-video')
                  AND (EXISTS(SELECT 1 FROM asset a WHERE a.id=r."assetId" AND a."ownerId"=r."ownerId")
                    OR (r.status NOT IN ('finalized','reused','removed')
                      AND (r."assetId" IS NULL OR r.status IN ('staging','validated','promoted','committed') OR r."reservedBytes">0)
                      AND (r."reservedBytes">0 OR r."stagingPath" IS NOT NULL OR r."promotedPath" IS NOT NULL OR r.sha256 IS NOT NULL
                        OR r.status IN ('staging','validated','promoted','committed'))))`.execute(db);
              knownFingerprints = new Set(editRows.map((row) => row.fingerprint));
              retainedEditsCache.set(familyKey, knownFingerprints);
            }
            if (!knownFingerprints.has(candidate.fingerprint) && knownFingerprints.size >= 20) {
              editLimitIds.push(candidate.id);
              continue;
            }
          }
          if (!Number.isSafeInteger(candidate.expectedSize) || candidate.expectedSize <= 0) {
            emptyIds.push(candidate.id);
            continue;
          }
          const isLarge = candidate.expectedSize >= ICLOUD_LARGE_FILE_BYTES;
          if (isLarge && used.activeLarge >= ICLOUD_LARGE_FILE_CONCURRENCY) {
            // Keep at most two 1 GiB+ transfers running at once per connection so huge videos get full link speed
            // while smaller items behind them continue using the remaining concurrency slots.
            skippedLarge = true;
            continue;
          }
          const exemptFromStagingBudget = candidate.expectedSize >= ICLOUD_STAGING_EXEMPT_BYTES;
          const additional = Math.max(0, candidate.expectedSize - Number(candidate.reservedBytes));
          const localBlocked = !exemptFromStagingBudget && additional > 0 && used.bytes + additional > maximumBytes;
          const globalBlocked =
            !exemptFromStagingBudget && additional > 0 && global.bytes + additional > maxStagingBytes;
          if (localBlocked || globalBlocked) {
            if ((localBlocked && used.retained > 0) || (globalBlocked && global.retained > 0)) {
              if (toLease.length === 0 && claimed.length === 0) {
                await sql`UPDATE public.icloud_connection SET state='error',"lastError"='staging_retained_capacity',"nextRunAt"=NULL WHERE id=${connectionId}::uuid`.execute(
                  db,
                );
              }
              return true;
            }
            if (additional > maxStagingBytes) {
              tooLargeIds.push(candidate.id);
              continue;
            }
            // A single file (under 10 GB) exceeding a smaller per-connection staging budget still runs solo
            // once this connection's staging queue is idle, within the server-wide staging cap.
            const soloOversized =
              localBlocked && !globalBlocked && additional > maximumBytes && used.bytes === 0 && toLease.length === 0;
            if (!soloOversized) {
              // Skip head-of-line oversized items that don't fit right now so smaller items can use free slots.
              continue;
            }
            knownFingerprints?.add(candidate.fingerprint);
            toLease.push({ id: candidate.id, leaseToken: randomUUID() });
            used.bytes += additional;
            global.bytes += additional;
            used.active += 1;
            global.active += 1;
            if (isLarge) {
              used.activeLarge += 1;
            }
            return true;
          }
          knownFingerprints?.add(candidate.fingerprint);
          toLease.push({ id: candidate.id, leaseToken: randomUUID() });
          if (!exemptFromStagingBudget) {
            used.bytes += additional;
            global.bytes += additional;
          }
          used.active += 1;
          global.active += 1;
          if (isLarge) {
            used.activeLarge += 1;
          }
        }
        return false;
      };

      const stopped = await evaluate(candidates);
      if (!stopped && !largeCapReachedAtStart && skippedLarge && toLease.length < slots) {
        // The first window hit the large-file concurrency cap; fetch eligible smaller items directly so
        // remaining slots are not left idle behind a long prefix of queued videos.
        const smallExtra: ICloudResource[] = [];
        for (const row of await fetchCandidates(true, windowSize)) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            smallExtra.push(row);
          }
        }
        await evaluate(smallExtra);
      }

      if (editLimitIds.length > 0) {
        await sql`UPDATE public.icloud_resource SET status='needs-review',"lastError"='retained_edit_limit',"leaseToken"=NULL,"leaseExpiresAt"=NULL,"nextAttemptAt"=NULL,"updatedAt"=now()
          WHERE id = ANY(${editLimitIds}::uuid[])`.execute(db);
      }
      if (emptyIds.length > 0) {
        await sql`UPDATE public.icloud_resource SET status='failed',"lastError"='staging_resource_empty'
          WHERE id = ANY(${emptyIds}::uuid[])`.execute(db);
      }
      if (tooLargeIds.length > 0) {
        await sql`UPDATE public.icloud_resource SET status='failed',"lastError"='staging_resource_too_large'
          WHERE id = ANY(${tooLargeIds}::uuid[])`.execute(db);
      }
      if (toLease.length > 0) {
        const leased = await sql<ICloudResource>`UPDATE public.icloud_resource r
          SET "leaseToken"=x."leaseToken"::uuid,
            "leaseExpiresAt"=now()+interval '30 minutes',
            "reservedBytes"=greatest(r."reservedBytes",r."expectedSize"),
            "updatedAt"=now()
          FROM jsonb_to_recordset(${JSON.stringify(toLease)}::text::jsonb) AS x(id uuid, "leaseToken" text)
          WHERE r.id = x.id RETURNING r.*, r."expectedSize"::float8 AS "expectedSize"`
          .execute(db)
          .then(({ rows }) => rows);
        const byId = new Map(leased.map((row) => [row.id, row]));
        for (const { id } of toLease) {
          const row = byId.get(id);
          if (row) {
            claimed.push(row);
          }
        }
      }
      return claimed;
    });
  }
  /** Keeps an item's claim while work on it goes on after its download: checking, copying, committing. */
  async renew(resource: ICloudResource): Promise<void> {
    await sql`UPDATE public.icloud_resource SET "leaseExpiresAt" = now() + interval '30 minutes'
      WHERE id = ${resource.id}::uuid AND "leaseToken" = ${resource.leaseToken}::uuid`.execute(this.db);
  }
  async progress(
    resource: ICloudResource,
    values: Partial<
      Pick<ICloudResource, 'status' | 'path' | 'stagingPath' | 'verification' | 'lastError' | 'sha1' | 'sha256'>
    >,
  ): Promise<boolean> {
    return this.active(
      async (db) =>
        (await sql`UPDATE public.icloud_resource SET
      ${sql.join(Object.entries(values).map(([key, value]) => sql`${sql.id(key)} = ${key === 'verification' ? sql`${value}::jsonb` : sql`${value}`}`))},
      "leaseExpiresAt" = now() + interval '30 minutes', "updatedAt" = now()
      WHERE id = ${resource.id}::uuid AND "leaseToken" = ${resource.leaseToken}::uuid RETURNING id`
          .execute(db)
          .then((result) => result.rows.length)) > 0,
    );
  }
  async finish(
    resource: ICloudResource,
    status: string,
    error: string | null = null,
    cleanup?: (current: ICloudResource) => Promise<void>,
    /** For a held item: library photos with the same file, for review to show. */
    matchAssetIds?: string[],
  ): Promise<void> {
    const committedFailure = status === 'committed' && error !== null;
    await this.active(async (db) => {
      if (committedFailure) {
        await sql`SELECT id FROM public.icloud_connection WHERE id=${resource.connectionId}::uuid FOR NO KEY UPDATE`.execute(
          db,
        );
      }
      const current = await sql<ICloudResource>`SELECT * FROM public.icloud_resource WHERE id=${resource.id}::uuid
        AND "leaseToken"=${resource.leaseToken}::uuid FOR UPDATE`
        .execute(db)
        .then(({ rows }) => rows[0]);
      if (!current || Object.hasOwn(current.verification ?? {}, 'auditValidationInputs')) return;
      if (current.auditRequestId) {
        const request = (
          await sql<{ purpose: string }>`SELECT purpose FROM public.icloud_identity_audit
          WHERE id=${current.auditRequestId}::uuid AND "ownerId"=${current.ownerId}::uuid
            AND "connectionId"=${current.connectionId}::uuid`.execute(db)
        ).rows[0];
        if (request?.purpose !== 'manual-session') return;
      }
      const terminal =
        ['finalized', 'needs-review', 'preserve-trashed', 'unsupported', 'failed'].includes(status) ||
        (status === 'retry' && current.attempts >= 7);
      if (terminal && status !== 'finalized') {
        await this.answerRepair(db, current, 'not-found');
      }
      const release = terminal && (!current.stagingPath || !!cleanup);
      if (terminal && current.stagingPath && cleanup) await cleanup(current);
      const { rows } = await sql<{
        attempts: number;
      }>`UPDATE public.icloud_resource SET status = CASE WHEN ${status}='retry' AND attempts >= 7 THEN 'failed' ELSE ${status} END, "lastError" = ${error}, "leaseToken" = NULL,
        "leaseExpiresAt" = NULL, "attempts" = "attempts" + CASE WHEN ${status} = 'retry' OR ${committedFailure} THEN 1 ELSE 0 END,
        "nextAttemptAt" = CASE WHEN ${status} = 'retry' OR (${status}='committed' AND ${error}::text IS NOT NULL)
          THEN now() + interval '1 minute' * least(1440, power(2, "attempts" + 1)) * (0.75 + random()*0.5) ELSE NULL END,
        "reservedBytes" = CASE WHEN ${release} OR (${status} = 'retry' AND "stagingPath" IS NULL) THEN 0 ELSE "reservedBytes" END,
        "stagingPath" = CASE WHEN ${release} THEN NULL ELSE "stagingPath" END, "updatedAt" = now(),
        source = CASE WHEN ${status} = 'needs-review' AND ${matchAssetIds?.length ? JSON.stringify(matchAssetIds) : null}::text::jsonb IS NOT NULL
          THEN jsonb_set(source, '{_sync}', coalesce(source->'_sync', '{}'::jsonb)
            || jsonb_build_object('reviewMatches', ${matchAssetIds?.length ? JSON.stringify(matchAssetIds) : null}::text::jsonb), true)
          ELSE source #- '{_sync,reviewMatches}' END
        WHERE id = ${resource.id}::uuid AND "leaseToken" = ${resource.leaseToken}::uuid RETURNING attempts`.execute(db);
      if (committedFailure && (rows[0]?.attempts ?? 0) >= 8) {
        await sql`UPDATE public.icloud_connection SET state='error',"lastError"='icloud_finalization_failed',"nextRunAt"=NULL
          WHERE id=${resource.connectionId}::uuid AND "ownerId"=${resource.ownerId}::uuid AND state='connected'`.execute(
          db,
        );
      }
    });
  }

  /** FL-538: an administrator paused new uploads for this account, so a run adds nothing. */
  async ownerUploadsPaused(ownerId: string): Promise<boolean> {
    const row = await this.db.selectFrom('user').select('uploadsPaused').where('id', '=', ownerId).executeTakeFirst();
    return row?.uploadsPaused === true;
  }

  /**
   * FL-363: the connections the overnight step checks: every connected one that is not waiting out a
   * back-off and has no run in progress, however recently it last ran.
   */
  async overnightConnections(): Promise<Array<{ id: string; ownerId: string }>> {
    return sql<{ id: string; ownerId: string }>`SELECT c.id, c."ownerId" FROM public.icloud_connection c
      WHERE c.state = 'connected' AND c."encryptedSession" IS NOT NULL AND c."lastError" IS DISTINCT FROM 'owner_removed'
        AND coalesce((c.config->>'automatic')::boolean, true)
        AND (c."nextRunAt" IS NULL OR c."nextRunAt" <= now())
        AND NOT EXISTS (SELECT 1 FROM media_operation o WHERE o."ownerId" = c."ownerId"
          AND o.kind = ${MediaOperationKind.ICloudSync} AND o.snapshot->>'connectionId' = c.id::text
          AND o.status = ANY(${[...ACTIVE_MEDIA_OPERATION_STATUSES]}::text[]))
      ORDER BY c.id LIMIT 100`
      .execute(this.db)
      .then((result) => result.rows);
  }
  /** FL-363: whether an iCloud Photos connection exists that the overnight step would check. */
  async hasConnections(): Promise<boolean> {
    const { rows } = await sql<{ found: boolean }>`SELECT EXISTS (SELECT 1 FROM public.icloud_connection c
      WHERE c.state = 'connected' AND c."encryptedSession" IS NOT NULL) found`.execute(this.db);
    return rows[0]?.found ?? false;
  }
  /** FL-363: whether any iCloud Photos run, other than an identity audit, is still in progress. */
  async hasActiveSync(): Promise<boolean> {
    const { rows } = await sql<{ found: boolean }>`SELECT EXISTS (SELECT 1 FROM media_operation o
      WHERE o.kind = ${MediaOperationKind.ICloudSync}
        AND o.snapshot->>'task' IS DISTINCT FROM 'identity-audit' AND o.snapshot->>'task' IS DISTINCT FROM 'identity-audit-weekly'
        AND o.status = ANY(${[...ACTIVE_MEDIA_OPERATION_STATUSES]}::text[])) found`.execute(this.db);
    return rows[0]?.found ?? false;
  }
  /** The connection's newest run, or its unfinished one when `activeOnly` (FL-68). Owner-scoped. */
  async latestOperation(
    connectionId: string,
    ownerId: string,
    options: {
      activeOnly?: boolean;
      includeAudits?: boolean;
    } = {},
    transaction?: Kysely<DB>,
  ): Promise<MediaOperation | undefined> {
    let query = (transaction ?? this.db)
      .selectFrom('media_operation')
      .selectAll()
      .where('ownerId', '=', ownerId)
      .where('kind', '=', MediaOperationKind.ICloudSync)
      .where(sql<string>`snapshot->>'connectionId'`, '=', connectionId);
    if (!options.includeAudits) {
      query = query.where(
        sql<boolean>`snapshot->>'task' IS DISTINCT FROM 'identity-audit' AND snapshot->>'task' IS DISTINCT FROM 'identity-audit-weekly'`,
      );
    }
    if (options.activeOnly) {
      query = query.where('status', 'in', [...ACTIVE_MEDIA_OPERATION_STATUSES]);
    }
    const row = await query.orderBy('createdAt', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
    return row as unknown as MediaOperation | undefined;
  }
  /**
   * The one way an iCloud run is queued (FL-68), for the schedule, the connection's controls and a
   * retry from Activity alike.
   *
   * Everything happens under the connection row's lock, so two requests (or a request and the
   * schedule) can never both find the connection idle and queue two runs: a connection has at most
   * one unfinished run. A retry clears the failure back-off first and a rescan forgets the inventory
   * checkpoints, both in the same transaction as the run they start.
   */
  async queueOperation(
    connectionId: string,
    ownerId: string,
    options: {
      trigger: ICloudRunTrigger;
      retryOfId?: string | null;
    },
  ): Promise<ICloudRunQueueResult> {
    return this.active(async (db): Promise<ICloudRunQueueResult> => {
      // FL-1872: the operation row below takes a key-share lock on the owner (its foreign key); take it before the
      // connection, in the same owner-then-connection order as `block()`, recovery and the weekly check.
      await db.selectFrom('user').select('id').where('id', '=', ownerId).forKeyShare().execute();
      const connection =
        await sql<ICloudConnection>`SELECT * FROM public.icloud_connection WHERE id = ${connectionId}::uuid
        AND "ownerId" = ${ownerId}::uuid AND "lastError" IS DISTINCT FROM 'owner_removed' FOR NO KEY UPDATE`
          .execute(db)
          .then(({ rows }) => rows[0]);
      if (!connection || connection.state === 'disconnected') {
        return { outcome: 'not-found' };
      }
      const active = await this.latestOperation(connectionId, ownerId, { activeOnly: true }, db);
      if (active) {
        if (
          options.trigger === 'manual' &&
          ['schedule', 'overnight'].includes(String((active.snapshot as Record<string, unknown>)?.trigger ?? ''))
        ) {
          // Allow an explicit manual Sync Now to bypass a quiet-hours deferral on an existing scheduled
          // operation without creating a second concurrent operation.
          const promoted = await sql<MediaOperation>`UPDATE media_operation
            SET snapshot = snapshot || '{"trigger":"manual"}'::jsonb,
                "retryAt" = CASE WHEN status = 'queued' THEN NULL ELSE "retryAt" END,
                "updatedAt" = now()
            WHERE id = ${active.id}::uuid AND "ownerId" = ${ownerId}::uuid
            RETURNING *`
            .execute(db)
            .then(({ rows }) => rows[0]);
          if (promoted) {
            return { outcome: 'existing', operation: promoted };
          }
        }
        return options.trigger === 'retry' || options.trigger === 'rescan'
          ? { outcome: 'busy', operation: active }
          : { outcome: 'existing', operation: active };
      }
      if (!connection.encryptedSession || !RUNNABLE_STATES[options.trigger].includes(connection.state)) {
        return { outcome: 'not-ready' };
      }
      switch (options.trigger) {
        case 'schedule': {
          const recent = await sql`SELECT 1 FROM media_operation WHERE "ownerId" = ${ownerId}::uuid
          AND kind = ${MediaOperationKind.ICloudSync} AND snapshot->>'connectionId' = ${connectionId} AND snapshot->>'task' IS DISTINCT FROM 'identity-audit' AND snapshot->>'task' IS DISTINCT FROM 'identity-audit-weekly'
          AND coalesce("finishedAt", "createdAt") > now() - make_interval(hours => ${connection.config.intervalHours}::int)
          LIMIT 1`.execute(db);
          if (
            recent.rows.length > 0 ||
            (connection.nextRunAt && new Date(connection.nextRunAt).getTime() > Date.now())
          ) {
            return { outcome: 'not-due' };
          }
          break;
        }
        case 'retry': {
          await this.retryFailures(connectionId, db);
          break;
        }
        case 'rescan': {
          await this.resetInventory(connectionId, db);
          break;
        }
        // No default
      }
      if (connection.state !== 'connected' || options.trigger === 'retry' || options.trigger === 'rescan') {
        // Asked for by the owner: the provider back-off and the last failure no longer apply.
        await sql`UPDATE public.icloud_connection SET state = 'connected', "lastError" = NULL, "nextRunAt" = NULL,
          "updatedAt" = now() WHERE id = ${connectionId}::uuid`.execute(db);
      }
      const operation = await db
        .insertInto('media_operation')
        .values({
          ownerId,
          kind: MediaOperationKind.ICloudSync,
          // The transfers run on this server's own workers; there is no remote to choose.
          destination: MediaOperationDestination.Local,
          destinationDetail: null,
          label: connection.label,
          assetId: null,
          resultAssetId: null,
          retryOfId: options.retryOfId ?? null,
          projectId: null,
          revisionId: null,
          snapshot: { connectionId, trigger: options.trigger },
          settings: {},
          estimate: null,
          result: null,
          totalUnits: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await sql`select pg_notify(${MEDIA_OPERATION_CHANNEL}, '')`.execute(db);
      return { outcome: 'created', operation: operation as unknown as MediaOperation };
    });
  }
  /** Close the connection's open run record without counting it complete: a cancel or a failure (FL-68). */
  async endRun(connectionId: string, status: 'cancelled' | 'failed'): Promise<void> {
    await this.active(async (db) => {
      await sql`UPDATE public.icloud_run SET status = ${status}, "finishedAt" = now()
        WHERE "connectionId" = ${connectionId}::uuid AND status IN ('running', 'queued')`.execute(db);
    });
  }
  /**
   * Forget a disconnected connection (FL-68): its inventory, checkpoints, run records and provenance.
   *
   * Imported photos are ordinary assets and stay exactly where they are; nothing here touches the
   * asset table or a managed original. Only this connection's private staging copies are released,
   * through `cleanup`, inside the transaction that deletes the rows, so a failed cleanup keeps them.
   * A connection with work between staging and commit keeps its rows: that work may already be
   * writing into the library, and it finishes after reconnecting.
   */
  async remove(
    id: string,
    ownerId: string,
    cleanup: (resources: ICloudResource[]) => Promise<void>,
  ): Promise<ICloudRemoveResult> {
    const removeConnection = async (db: Kysely<DB>): Promise<ICloudRemoveResult> => {
      const connection = await sql<ICloudConnection>`SELECT * FROM public.icloud_connection
        WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid FOR UPDATE`
        .execute(db)
        .then(({ rows }) => rows[0]);
      if (!connection) {
        return 'not-found';
      }
      // FL-2305: a connection that holds no Apple session has nothing to disconnect, so one that never signed
      // in (a mistaken Add connection) can be removed as it is. One mid sign-in is left until that settles.
      const holdsSession = !!connection.encryptedSession || connection.state === 'authenticating';
      if (connection.state !== 'disconnected' && holdsSession) {
        return 'still-connected';
      }
      if (await this.latestOperation(id, ownerId, { activeOnly: true, includeAudits: true }, db)) {
        return 'busy';
      }
      const { rows: inFlight } = await sql`SELECT 1 FROM public.icloud_resource WHERE "connectionId" = ${id}::uuid
        AND (status IN ('validated', 'promoted', 'committed') OR "pendingJobs" <> '[]'::jsonb) LIMIT 1`.execute(db);
      if (inFlight.length > 0) {
        return 'in-flight';
      }
      const { rows: retained } = await sql<ICloudResource>`SELECT * FROM public.icloud_resource
        WHERE "connectionId"=${id}::uuid
          AND (verification ? 'auditValidationInputs' OR ("auditRequestId" IS NOT NULL AND status NOT IN ('finalized','removed'))) FOR UPDATE`.execute(
        db,
      );
      for (const resource of retained) {
        if (!(await this.staging.authenticateDisposedValidationInputs(db as Transaction<DB>, resource)))
          return 'in-flight';
      }
      const { rows: staged } = await sql<ICloudResource>`SELECT *, "expectedSize"::float8 AS "expectedSize"
        FROM public.icloud_resource WHERE "connectionId" = ${id}::uuid AND "stagingPath" IS NOT NULL
          AND status NOT IN ('finalized', 'removed')`.execute(db);
      await cleanup(staged);
      await sql`DELETE FROM public.icloud_connection WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid`.execute(
        db,
      );
      return 'removed';
    };
    return this.staging.withCryptography(() => this.active(removeConnection));
  }
  /**
   * Reconciliation findings for the owner (FL-68), newest first: items that need review, failed or
   * are unsupported, items kept in the trash here although iCloud still has them, and items deleted
   * in iCloud that stayed here. Nothing is ever removed on the strength of these rows.
   *
   * A private item (hidden in iCloud, or Locked here) is left out unless `includePrivate`, which the
   * caller only passes for an unlocked session: its file name is itself private.
   */
  async reviewItems(connectionId: string, ownerId: string, includePrivate: boolean): Promise<ICloudReviewItem[]> {
    const { rows } = await sql<ICloudReviewItem>`WITH eligible AS (
        SELECT r.id AS "resourceId", r."libraryKey", r."sourceAssetId", r.role, r."updatedAt",
          CASE WHEN r.status = 'preserve-trashed' THEN 'kept-trashed'
            WHEN NOT coalesce((r.source->>'current')::boolean, true) THEN 'source-removed'
            WHEN r.status = 'failed' THEN 'failed'
            WHEN r.status = 'unsupported' THEN 'unsupported'
            ELSE 'review' END AS kind,
          coalesce(r."lastError", r.source#>>'{_sync,relations,reason}', r.source#>>'{_sync,metadata,reason}') AS reason,
          CASE WHEN a.id IS NOT NULL THEN a."originalFileName" ELSE r.source->>'originalFileName' END AS "fileName",
          CASE WHEN a.id IS NOT NULL AND a."deletedAt" IS NULL THEN a.id END AS "assetId"
        FROM public.icloud_resource r
          LEFT JOIN asset a ON a.id = r."assetId" AND a."ownerId" = r."ownerId"
        WHERE r."connectionId" = ${connectionId}::uuid AND r."ownerId" = ${ownerId}::uuid
          AND r.role <> 'motion'
          AND (
            (coalesce((r.source->>'current')::boolean, true) AND (r.status IN ('needs-review', 'failed', 'unsupported', 'preserve-trashed')
              OR r.source#>>'{_sync,metadata,status}' = 'needs-review' OR r.source#>>'{_sync,relations,status}' = 'needs-review'))
            OR (coalesce((r.source->>'sourceDisappeared')::boolean, false) AND a.id IS NOT NULL AND a."deletedAt" IS NULL)
          )
          AND (${includePrivate}::boolean OR (NOT coalesce((r.source->>'isHidden')::boolean, false)
            AND NOT EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId" = r."assetId")))
          AND NOT coalesce(r.source#>'{_sync,acceptedReasons}' ? r."lastError", false)
      )
      SELECT e."resourceId", e.role, e.kind, e.reason, e."fileName", e."assetId"
      FROM eligible e
      WHERE e.role <> 'edited-motion'
        OR NOT EXISTS (
          SELECT 1 FROM eligible p
          WHERE p."libraryKey" = e."libraryKey" AND p."sourceAssetId" = e."sourceAssetId"
            AND p.role <> 'edited-motion'
        )
      ORDER BY e."updatedAt" DESC, e."resourceId" LIMIT 50`.execute(this.db);
    return rows;
  }
  /**
   * Every resource waiting for a person's review, with what accepting it does. An accepted reason stays settled
   * until the item needs review for a different one.
   */
  private reviewResources(where: RawBuilder<unknown>, includePrivate: boolean) {
    return sql`SELECT f.*, ${reviewGroupSql} AS "group", ${reviewEffectSql} AS effect FROM (
        SELECT r.id, r."connectionId", r."ownerId", r."libraryKey", r."sourceAssetId", r.role, r.status, r."assetId",
          r."stagingPath", r."leaseToken", r.source,
          coalesce(CASE WHEN r.status='needs-review' THEN r."lastError"
            WHEN r.source#>>'{_sync,relations,status}'='needs-review' THEN r.source#>>'{_sync,relations,reason}'
            ELSE r.source#>>'{_sync,metadata,reason}' END, 'unknown') AS reason
        FROM public.icloud_resource r
        WHERE ${where} AND r."auditRequestId" IS NULL AND r.role <> 'motion'
          AND coalesce((r.source->>'current')::boolean, true)
          AND NOT coalesce(r.verification ? 'auditValidationInputs', false)
          AND (r.status='needs-review' OR r.source#>>'{_sync,metadata,status}'='needs-review'
            OR r.source#>>'{_sync,relations,status}'='needs-review')
          AND (${includePrivate}::boolean OR (NOT coalesce((r.source->>'isHidden')::boolean, false)
            AND NOT EXISTS (SELECT 1 FROM public.asset_lock l WHERE l."assetId" = r."assetId")))
      ) f
      WHERE f.reason <> ALL(${ICLOUD_RELEASED_REVIEW_REASONS}::text[])
        AND NOT coalesce(f.source#>'{_sync,acceptedReasons}' ? f.reason, false)`;
  }
  /** One row per photo: its original when that is what needs review, so a photo and its edits count once. */
  private reviewPhotos(where: RawBuilder<unknown>, includePrivate: boolean) {
    return sql`SELECT DISTINCT ON (s."libraryKey", s."sourceAssetId") s.*
      FROM (${this.reviewResources(where, includePrivate)}) s
      ORDER BY s."libraryKey", s."sourceAssetId", (s.role = 'original') DESC, (s.role <> 'edited-motion') DESC, s.id`;
  }
  async reviewPage(
    connectionId: string,
    ownerId: string,
    includePrivate: boolean,
    { group, page, size }: { group?: string; page: number; size: number },
  ): Promise<ICloudReviewPage> {
    const where = sql`r."connectionId"=${connectionId}::uuid AND r."ownerId"=${ownerId}::uuid`;
    const photos = this.reviewPhotos(where, includePrivate);
    const { rows: totals } = await sql<{ group: ICloudReviewGroup; effect: ICloudReviewEffect; count: number }>`
      SELECT p."group", p.effect, count(*)::int AS count FROM (${photos}) p GROUP BY 1, 2`.execute(this.db);
    const inView = totals.filter((row) => !group || row.group === group);
    const total = inView.reduce((sum, row) => sum + row.count, 0);
    const effects = { useExisting: 0, keepCurrent: 0, tryAgain: 0 };
    for (const row of inView) {
      effects[REVIEW_EFFECT_KEYS[row.effect]] += row.count;
    }
    const groups = new Map<ICloudReviewGroup, number>();
    for (const row of totals) {
      groups.set(row.group, (groups.get(row.group) ?? 0) + row.count);
    }
    const last = Math.max(1, Math.ceil(total / size));
    const current = Math.min(page, last);
    // ponytail: offset paging over a few thousand rows at most; keyset it if a library ever holds far more.
    const visible = (alias: string) =>
      sql`(${includePrivate}::boolean OR NOT EXISTS (SELECT 1 FROM public.asset_lock l WHERE l."assetId" = ${sql.ref(alias)}.id))`;
    const { rows } = await sql<ICloudReviewRow>`
      SELECT p.id AS "resourceId", p."group", p.effect, p.reason,
        CASE WHEN a.id IS NOT NULL THEN a."originalFileName" ELSE p.source->>'originalFileName' END AS "fileName",
        p.source->>'fileCreatedAt' AS "takenAt", coalesce(a.id, h.id, m.id) AS "previewAssetId", a.id AS "icloudAssetId",
        p.source#>>'{resource,size}' AS "fileSize", nullif(concat_ws(' ', ex.make, ex.model), '') AS camera,
        p.source->>'isFavorite' AS "icloudFavorite", a."isFavorite" AS "libraryFavorite", a."fileCreatedAt" AS "libraryTakenAt",
        mv.name AS "icloudVideo", lv."originalFileName" AS "libraryVideo",
        ed.total AS "icloudEdits", ed.kept AS "libraryEdits", coalesce(st.ids, ed.ids) AS "relatedAssetIds"
      FROM (${photos}) p
        LEFT JOIN public.asset a ON a.id = p."assetId" AND a."ownerId" = p."ownerId" AND a."deletedAt" IS NULL
        -- An item not imported yet shows a library photo with the same file, noted when it was held, else one with
        -- its name and capture time.
        LEFT JOIN LATERAL (SELECT x.id FROM jsonb_array_elements_text(p.source#>'{_sync,reviewMatches}') WITH ORDINALITY j(id, n)
            JOIN public.asset x ON x.id::text = j.id
          WHERE a.id IS NULL AND x."ownerId" = p."ownerId" AND x."deletedAt" IS NULL AND x.visibility IN ('timeline', 'archive')
            AND (${includePrivate}::boolean OR NOT EXISTS (SELECT 1 FROM public.asset_lock l WHERE l."assetId" = x.id))
          ORDER BY j.n LIMIT 1) h ON true
        LEFT JOIN LATERAL (SELECT x.id FROM public.asset x
          WHERE a.id IS NULL AND h.id IS NULL AND x."ownerId" = p."ownerId" AND x."deletedAt" IS NULL AND x.visibility = 'timeline'
            AND x."originalFileName" = p.source->>'originalFileName'
            AND to_char(x."fileCreatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') = left(p.source->>'fileCreatedAt', 19)
            AND (${includePrivate}::boolean OR NOT EXISTS (SELECT 1 FROM public.asset_lock l WHERE l."assetId" = x.id))
          ORDER BY x.id LIMIT 1) m ON true
        LEFT JOIN public.asset_exif ex ON ex."assetId" = coalesce(a.id, h.id, m.id)
        -- Live Photo: the video iCloud pairs with this photo, and the one the library has.
        LEFT JOIN public.asset lv ON p."group" = 'live-photo' AND lv.id = a."livePhotoVideoId"
        LEFT JOIN LATERAL (SELECT s.source->>'originalFileName' AS name FROM public.icloud_resource s
          WHERE p."group" = 'live-photo' AND s."connectionId" = p."connectionId" AND s."libraryKey" = p."libraryKey"
            AND s."sourceAssetId" = p."sourceAssetId" AND s.role = 'motion' AND s."auditRequestId" IS NULL
            AND coalesce((s.source->>'current')::boolean, true) ORDER BY s.id LIMIT 1) mv ON true
        -- Edited versions: how many iCloud has, and the latest ones the library keeps.
        LEFT JOIN LATERAL (SELECT count(*)::int AS total, count(x.id)::int AS kept,
            (array_agg(x.id ORDER BY s."updatedAt" DESC) FILTER (WHERE x.id IS NOT NULL))[1:4] AS ids
          FROM public.icloud_resource s
            LEFT JOIN public.asset x ON x.id = s."assetId" AND x."ownerId" = p."ownerId" AND x."deletedAt" IS NULL
              AND x.id IS DISTINCT FROM a.id AND ${visible('x')}
          WHERE p."group" = 'edits' AND s."connectionId" = p."connectionId" AND s."libraryKey" = p."libraryKey"
            AND s."sourceAssetId" = p."sourceAssetId" AND s.role IN ('edited-image', 'edited-video')
            AND s."auditRequestId" IS NULL AND coalesce((s.source->>'current')::boolean, true)) ed ON p."group" = 'edits'
        -- Stack changed: the photos it sits with in the library.
        LEFT JOIN LATERAL (SELECT array_agg(x.id ORDER BY x."fileCreatedAt", x.id) AS ids FROM (SELECT x.id, x."fileCreatedAt"
            FROM public.asset x WHERE p."group" = 'stack' AND a."stackId" IS NOT NULL AND x."stackId" = a."stackId"
              AND x.id <> a.id AND x."ownerId" = p."ownerId" AND x."deletedAt" IS NULL AND ${visible('x')}
            ORDER BY x."fileCreatedAt", x.id LIMIT 4) x) st ON p."group" = 'stack'
      WHERE (${group ?? null}::text IS NULL OR p."group" = ${group ?? null})
      ORDER BY p.source->>'fileCreatedAt' DESC NULLS LAST, p.id
      LIMIT ${size} OFFSET ${(current - 1) * size}`.execute(this.db);
    let privateWaiting = 0;
    if (!includePrivate) {
      const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS count
        FROM (${this.reviewPhotos(where, true)}) p`.execute(this.db);
      privateWaiting = Math.max(0, (rows[0]?.count ?? 0) - totals.reduce((sum, row) => sum + row.count, 0));
    }
    const { rows: locked } = await sql<{ count: number }>`SELECT count(DISTINCT r."assetId")::int AS count
      FROM public.icloud_resource r JOIN public.asset_lock l ON l."assetId" = r."assetId"
      WHERE ${where} AND r."auditRequestId" IS NULL AND r.source->>'isHidden' = 'true'`.execute(this.db);
    return {
      total,
      page: current,
      pages: last,
      size,
      groups: [...groups].map(([id, count]) => ({ group: id, count })),
      effects,
      privateWaiting,
      hiddenLocked: locked[0]?.count ?? 0,
      items: rows.map((row) => ({
        resourceId: row.resourceId,
        group: row.group,
        effect: row.effect,
        reason: row.reason,
        fileName: row.fileName,
        takenAt: row.takenAt,
        previewAssetId: row.previewAssetId,
        icloudAssetId: row.icloudAssetId,
        relatedAssetIds: row.relatedAssetIds ?? [],
        differences: reviewDifferences(row),
        fileSize: row.fileSize === null || !/^\d+$/.test(row.fileSize) ? null : Number(row.fileSize),
        camera: row.camera,
      })),
    };
  }
  /**
   * Settle photos in review. Keeping what is here only records the answer; using a matching photo or trying again
   * puts the item back in line. An item a worker holds right now is left alone and stays in the list.
   */
  async acceptReview(
    connectionId: string,
    ownerId: string,
    includePrivate: boolean,
    selection: { resourceIds?: string[]; all?: boolean; group?: string; exceptResourceIds?: string[] },
  ): Promise<{ accepted: number; requeued: number }> {
    return this.active(async (db) => {
      const where = sql`r."connectionId"=${connectionId}::uuid AND r."ownerId"=${ownerId}::uuid`;
      const chosen = selection.all
        ? sql`(${selection.group ?? null}::text IS NULL OR p."group" = ${selection.group ?? null})
            AND p.id <> ALL(${selection.exceptResourceIds ?? []}::uuid[])`
        : sql`p.id = ANY(${selection.resourceIds ?? []}::uuid[])`;
      const { rows } = await sql<{ accepted: number; requeued: number }>`
        WITH chosen AS (SELECT p."libraryKey", p."sourceAssetId"
            FROM (${this.reviewPhotos(where, includePrivate)}) p WHERE ${chosen}),
          family AS (SELECT s.id, s.reason, s.effect FROM (${this.reviewResources(where, includePrivate)}) s
            JOIN chosen c ON c."libraryKey" = s."libraryKey" AND c."sourceAssetId" = s."sourceAssetId"),
          settled AS (
            UPDATE public.icloud_resource r SET
              source = CASE WHEN f.effect = 'try-again' THEN r.source ELSE jsonb_set(r.source, '{_sync}',
                coalesce(r.source->'_sync', '{}'::jsonb) || jsonb_build_object('acceptedReasons',
                  coalesce(r.source#>'{_sync,acceptedReasons}', '[]'::jsonb) || to_jsonb(f.reason)), true) END,
              status = CASE WHEN f.effect <> 'keep-current' AND r.status = 'needs-review' THEN 'pending' ELSE r.status END,
              attempts = CASE WHEN f.effect <> 'keep-current' AND r.status = 'needs-review' THEN 0 ELSE r.attempts END,
              "nextAttemptAt" = CASE WHEN f.effect <> 'keep-current' AND r.status = 'needs-review' THEN NULL ELSE r."nextAttemptAt" END,
              "updatedAt" = now()
            FROM family f
            WHERE r.id = f.id AND r."leaseToken" IS NULL AND (f.effect = 'keep-current' OR r."stagingPath" IS NULL)
            RETURNING r."libraryKey", r."sourceAssetId", f.effect)
        SELECT count(DISTINCT ("libraryKey", "sourceAssetId"))::int AS accepted,
          count(DISTINCT ("libraryKey", "sourceAssetId")) FILTER (WHERE effect <> 'keep-current')::int AS requeued
        FROM settled`.execute(db);
      return rows[0] ?? { accepted: 0, requeued: 0 };
    });
  }
  /** One notification for the owner (FL-68). Plain wording; never a file name or a path. */
  async notify(
    ownerId: string,
    level: NotificationLevel,
    title: string,
    description: string,
    /** `dedupeKey`: what makes two notifications the same, when their text is not (it counts days). */
    options?: { template?: SystemNotificationTemplate; dedupeHours?: number; dedupeKey?: string },
  ): Promise<void> {
    let renderedTitle = title;
    let renderedBody = description;
    if (options?.template) {
      try {
        const metaRows = await sql<{ key: string; value: Record<string, unknown> }>`
          SELECT key, value FROM user_metadata WHERE "userId" = ${ownerId}::uuid AND key = 'preferences' LIMIT 1`.execute(
          this.db,
        );
        const locale = notificationLocaleOf(getPreferences(metaRows.rows as never));
        const localized = renderSystemNotification(options.template, locale, { title, body: description });
        renderedTitle = localized.title;
        renderedBody = localized.body;
      } catch {
        // Keep English fallback if user preferences cannot be read.
      }
    }
    if (options?.dedupeHours && options.dedupeHours > 0) {
      const existing = await sql`
        SELECT 1 FROM notification
        WHERE "userId" = ${ownerId}::uuid
          AND ${
            options.dedupeKey
              ? sql`data->>'dedupeKey' = ${options.dedupeKey}`
              : sql`title = ${renderedTitle} AND description = ${renderedBody}`
          }
          AND "createdAt" > now() - make_interval(hours => ${options.dedupeHours}::int)
        LIMIT 1`.execute(this.db);
      if (existing.rows.length > 0) {
        return;
      }
    }
    await this.db
      .insertInto('notification')
      .values({
        userId: ownerId,
        type: NotificationType.Custom,
        level,
        title: renderedTitle,
        description: renderedBody,
        ...(options?.dedupeKey && { data: { dedupeKey: options.dedupeKey } }),
      })
      .execute();
  }

  /** Paginated list of queued/retrying/failed/unsupported items for per-item inspection and retry/skip. */
  async listQueueItems(
    connectionId: string,
    ownerId: string,
    options: { status?: ICloudQueueItemStatus; page: number; size: number; includePrivate: boolean },
  ) {
    const allowedStatuses: ICloudQueueItemStatus[] = options.status
      ? [options.status]
      : ['failed', 'unsupported', 'retry', 'pending'];
    const privacyFence = options.includePrivate ? sql`` : sql`AND NOT coalesce((source->>'isHidden')::boolean, false)`;
    const where = sql`"connectionId" = ${connectionId}::uuid AND "ownerId" = ${ownerId}::uuid
      AND "auditRequestId" IS NULL AND coalesce((source->>'current')::boolean, true)
      AND status = ANY(${allowedStatuses}::text[]) ${privacyFence}`;
    const offset = (options.page - 1) * options.size;
    const [countResult, rowsResult] = await Promise.all([
      sql<{ total: number }>`SELECT count(*)::int AS total FROM public.icloud_resource WHERE ${where}`.execute(this.db),
      sql<{
        id: string;
        fileName: string | null;
        role: string;
        status: ICloudQueueItemStatus;
        expectedSize: number;
        attempts: number;
        lastError: string | null;
        nextAttemptAt: Date | null;
      }>`SELECT id, source->>'originalFileName' AS "fileName", role, status,
          "expectedSize"::float8 AS "expectedSize", attempts, "lastError", "nextAttemptAt"
        FROM public.icloud_resource
        WHERE ${where}
        ORDER BY CASE status WHEN 'failed' THEN 0 WHEN 'retry' THEN 1 WHEN 'unsupported' THEN 2 ELSE 3 END,
          "updatedAt" DESC, id
        LIMIT ${options.size} OFFSET ${offset}`.execute(this.db),
    ]);
    const total = countResult.rows[0]?.total ?? 0;
    const pages = Math.max(1, Math.ceil(total / options.size));
    return {
      total,
      page: options.page,
      pages,
      size: options.size,
      items: rowsResult.rows.map((row) => ({
        id: row.id,
        fileName: row.fileName,
        role: row.role,
        status: row.status,
        expectedSize: Math.max(0, Math.round(Number(row.expectedSize ?? 0))),
        attempts: row.attempts,
        lastError: row.lastError,
        nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt).toISOString() : null,
      })),
    };
  }

  /** Resets a single failed/unsupported/retrying item back to pending for immediate re-download. */
  async retryQueueItem(
    connectionId: string,
    ownerId: string,
    itemId: string,
    includePrivate = false,
  ): Promise<boolean> {
    return this.active(async (db) => {
      const privacyFence = includePrivate ? sql`` : sql`AND NOT coalesce((source->>'isHidden')::boolean, false)`;
      const { rows } = await sql<{ id: string }>`
        UPDATE public.icloud_resource
        SET status = 'pending', attempts = 0, "lastError" = NULL, "nextAttemptAt" = NULL, "updatedAt" = now()
        WHERE id = ${itemId}::uuid AND "connectionId" = ${connectionId}::uuid AND "ownerId" = ${ownerId}::uuid
          AND "auditRequestId" IS NULL AND coalesce((source->>'current')::boolean, true)
          AND status IN ('failed', 'unsupported', 'retry') ${privacyFence}
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now())
        RETURNING id`.execute(db);
      return rows.length > 0;
    });
  }

  /** Marks a single non-leased queued/retrying/failed item skipped (unsupported / owner_skipped). */
  async skipQueueItem(
    connectionId: string,
    ownerId: string,
    itemId: string,
    includePrivate = false,
    cleanupPartial?: (resource: ICloudResource) => Promise<boolean>,
  ): Promise<boolean> {
    return this.active(async (db) => {
      const privacyFence = includePrivate ? sql`` : sql`AND NOT coalesce((source->>'isHidden')::boolean, false)`;
      const row = await sql<ICloudResource>`
        SELECT *, "expectedSize"::float8 AS "expectedSize" FROM public.icloud_resource
        WHERE id = ${itemId}::uuid AND "connectionId" = ${connectionId}::uuid AND "ownerId" = ${ownerId}::uuid
          AND "auditRequestId" IS NULL AND coalesce((source->>'current')::boolean, true)
          AND status IN ('failed', 'retry', 'pending') ${privacyFence}
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now())
        FOR UPDATE`
        .execute(db)
        .then(({ rows }) => rows[0]);
      if (!row) {
        return false;
      }
      const cleaned = row.stagingPath && cleanupPartial ? await cleanupPartial(row).catch(() => false) : true;
      await sql`
        UPDATE public.icloud_resource
        SET status = 'unsupported', "lastError" = 'owner_skipped', "nextAttemptAt" = NULL,
            "leaseToken" = NULL, "leaseExpiresAt" = NULL,
            "stagingPath" = CASE WHEN ${cleaned} THEN NULL ELSE "stagingPath" END,
            "reservedBytes" = CASE WHEN ${cleaned} THEN 0 ELSE "reservedBytes" END,
            "updatedAt" = now()
        WHERE id = ${itemId}::uuid`.execute(db);
      return true;
    });
  }
  async inventory(connectionId: string, transaction?: Kysely<DB>) {
    // FL-2446: `fields` is checked too, for a deleted zone an earlier version stored as live: a run waiting to
    // retry does not list the libraries again
    const libraries = await sql<{
      id: string;
      fields: ICloudLibrary;
    }>`SELECT "recordId" AS id, fields
      FROM public.icloud_record WHERE "connectionId" = ${connectionId}::uuid AND "recordType" = 'Library' AND NOT deleted
        AND fields->>'deleted' IS DISTINCT FROM 'true'
      ORDER BY "recordId" LIMIT 101`
      .execute(transaction ?? this.db)
      .then((result) => result.rows);
    const albums = await sql<{
      id: string;
      libraryId: string;
      name: string;
      parentId: string | null;
      folder: boolean;
      shared: ICloudSharedAlbum | null;
    }>`
      SELECT ("libraryKey" || ':' || "sourceId") AS id, "libraryKey" AS "libraryId", name, COALESCE((source->>'isFolder')::boolean, false) AS folder, CASE WHEN "parentSourceId" IS NULL THEN NULL ELSE "libraryKey" || ':' || "parentSourceId" END AS "parentId",
        source->>'sharedCollection' AS shared
      FROM public.icloud_album WHERE "connectionId" = ${connectionId}::uuid AND NOT deleted AND "libraryKey" <> ''
      ORDER BY "libraryKey", "sourceId" LIMIT 10001`
      .execute(transaction ?? this.db)
      .then((result) => result.rows);
    // FL-1956: the Shared Albums the last listings still saw (two missed listings end one: sweepCollections)
    const collections = await sql<{
      id: string;
      fields: ICloudLibrary;
    }>`SELECT "recordId" AS id, fields
      FROM public.icloud_record WHERE "connectionId" = ${connectionId}::uuid AND "recordType" = 'SharedCollection' AND NOT deleted
        AND fields->>'deleted' IS DISTINCT FROM 'true'
      ORDER BY "recordId" LIMIT 1000`
      .execute(transaction ?? this.db)
      .then((result) => result.rows);
    // ponytail: past 1000 Shared Albums the rest wait (the listing never fails over them); page them if anyone has that many
    if (libraries.length > 100 || albums.length > 10_000) {
      throw new Error('icloud_inventory_limit_exceeded');
    }
    return { libraries, albums, collections };
  }
  /**
   * FL-1956: after a complete libraries listing that asked for Shared Albums, one the listing did not see is counted
   * once for that listing, and ends only when two listings in a row missed it: a listing begun before the server
   * asked for them (the flag is not in the cursor) can miss every album once. An ended album keeps its Frameleaf
   * album and photos; only its sync stops, and it says so (sharedCollection "ended"). Seen again, it resumes.
   */
  async sweepCollections(connectionId: string, transaction?: Kysely<DB>) {
    await this.active(async (db) => {
      const snapshotId = (await this.checkpoint(connectionId, 'libraries', db))?.snapshotId;
      if (!snapshotId) {
        return;
      }
      await sql`UPDATE public.icloud_record SET fields = fields || jsonb_build_object('__icloudMissed',
          coalesce((fields->>'__icloudMissed')::int, 0) + 1, '__icloudMissedSnapshot', ${snapshotId}::text)
        WHERE "connectionId"=${connectionId}::uuid AND "recordType"='SharedCollection' AND NOT deleted
          AND fields->>'__icloudSnapshot' IS DISTINCT FROM ${snapshotId}
          AND fields->>'__icloudMissedSnapshot' IS DISTINCT FROM ${snapshotId}`.execute(db);
      await sql`UPDATE public.icloud_record SET deleted=true
        WHERE "connectionId"=${connectionId}::uuid AND "recordType"='SharedCollection' AND NOT deleted
          AND coalesce((fields->>'__icloudMissed')::int, 0) >= 2`.execute(db);
      await sql`UPDATE public.icloud_album s SET source = s.source || '{"sharedCollection":"ended"}'::jsonb
        FROM public.icloud_record r WHERE r."connectionId"=${connectionId}::uuid AND r."recordType"='SharedCollection' AND r.deleted
          AND s."connectionId"=r."connectionId" AND s."libraryKey"=r."recordId" AND s."sourceId"=${COLLECTION_ALBUM}
          AND s.source->>'sharedCollection' IS DISTINCT FROM 'ended'`.execute(db);
      // one seen again is live again, synced or not (an album choice may leave it out)
      await sql`UPDATE public.icloud_album s SET source = s.source || jsonb_build_object('sharedCollection',
          CASE WHEN r.fields->>'area'='private' THEN 'made' ELSE 'joined' END)
        FROM public.icloud_record r WHERE r."connectionId"=${connectionId}::uuid AND r."recordType"='SharedCollection' AND NOT r.deleted
          AND s."connectionId"=r."connectionId" AND s."libraryKey"=r."recordId" AND s."sourceId"=${COLLECTION_ALBUM}
          AND s.source->>'sharedCollection'='ended'`.execute(db);
    }, transaction);
  }
  /**
   * FL-1956: a Shared Album as one iCloud album (made under the connection's iCloud collection by album
   * reconciliation) holding every photo its zone has now. Once a run, after its change feed is read whole.
   */
  async saveCollectionAlbum(
    connectionId: string,
    collectionKey: string,
    collection: ICloudLibrary,
    transaction?: Kysely<DB>,
  ) {
    await this.active(async (db) => {
      const scope = `memberships:${collectionKey}:${COLLECTION_ALBUM}`;
      if ((await this.checkpoint(connectionId, scope, db))?.complete) {
        return;
      }
      const shared: ICloudSharedAlbum = collection.area === 'private' ? 'made' : 'joined';
      const title = collection.title?.trim();
      await sql`INSERT INTO public.icloud_album ("connectionId","libraryKey","sourceId","parentSourceId",name,deleted,source)
        VALUES (${connectionId}::uuid,${collectionKey},${COLLECTION_ALBUM},NULL,${title || 'Shared album'},false,
          ${JSON.stringify({ sharedCollection: shared })}::text::jsonb)
        -- a listing that could not read the name (throttled) keeps the one already known
        ON CONFLICT ("connectionId","libraryKey","sourceId") DO UPDATE SET
          name=CASE WHEN ${!!title}::boolean THEN excluded.name ELSE public.icloud_album.name END,deleted=false,
          source=public.icloud_album.source || excluded.source`.execute(db);
      const snapshotId = randomUUID();
      await sql`INSERT INTO public.icloud_membership ("connectionId","libraryKey","sourceAlbumId","sourceAssetId","snapshotId","sourcePresent")
        SELECT ${connectionId}::uuid,${collectionKey},${COLLECTION_ALBUM},"recordId",${snapshotId}::uuid,true
        FROM public.icloud_record WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${collectionKey}
          AND "recordType"='CPLAsset' AND NOT deleted
        ON CONFLICT ("connectionId","libraryKey","sourceAlbumId","sourceAssetId") DO UPDATE SET "snapshotId"=excluded."snapshotId","sourcePresent"=true`.execute(
        db,
      );
      await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${connectionId}::uuid
        AND "libraryKey"=${collectionKey} AND "sourceAlbumId"=${COLLECTION_ALBUM} AND "snapshotId" <> ${snapshotId}::uuid`.execute(
        db,
      );
      await sql`INSERT INTO public.icloud_checkpoint ("connectionId",scope,cursor,complete,"snapshotId")
        VALUES (${connectionId}::uuid,${scope},NULL,true,${snapshotId}::uuid)
        ON CONFLICT ("connectionId",scope) DO UPDATE SET complete=true,"snapshotId"=excluded."snapshotId","updatedAt"=now()`.execute(
        db,
      );
    }, transaction);
  }
  setBridgeEditedLivePhotoPairing(connectionId: string, supported: boolean): void {
    this.editedLivePhotoPairingByConnection.set(connectionId, supported);
  }
  /** Keyset join: masters and logical assets may have arrived on different pages. */
  async materialize(
    connection: ICloudConnection,
    libraryKey: string,
    library: ICloudLibrary,
    transaction?: Kysely<DB>,
    limit = 100,
  ): Promise<boolean> {
    return this.active(async (db) => {
      const scope = `materialize:${libraryKey}`;
      const checkpoint = await sql<{
        cursor: string;
        complete: boolean;
      }>`SELECT cursor, complete FROM public.icloud_checkpoint
        WHERE "connectionId" = ${connection.id}::uuid AND scope = ${scope} FOR UPDATE`
        .execute(db)
        .then((result) => result.rows[0]);
      if (checkpoint?.complete) {
        return true;
      }
      const rows = await this.materializeRows(
        db,
        connection,
        libraryKey,
        library,
        sql`"recordId" > ${checkpoint?.cursor ?? ''} ORDER BY "recordId" LIMIT ${limit}`,
        false,
      );
      const complete = rows.length < limit;
      await sql`INSERT INTO public.icloud_checkpoint ("connectionId",scope,cursor,complete,"snapshotId")
        VALUES (${connection.id}::uuid,${scope},to_jsonb(${rows.at(-1)?.recordName ?? ''}::text),${complete},gen_random_uuid())
        ON CONFLICT ("connectionId",scope) DO UPDATE SET cursor=excluded.cursor,complete=excluded.complete,"updatedAt"=now()`.execute(
        db,
      );
      return complete;
    }, transaction);
  }
  /** Larger keyset materialization page used by the sync loop to avoid re-walking checkpoints every 100 rows. */
  materializePage(
    connection: ICloudConnection,
    libraryKey: string,
    library: ICloudLibrary,
    transaction?: Kysely<DB>,
  ): Promise<boolean> {
    return this.materialize(connection, libraryKey, library, transaction, 1000);
  }
  /**
   * FL-1685: the photos of one inventory page, queued for download as the page lands, so a first sync of a large
   * library downloads from its first step instead of after hours of listing. Only photos whose master is already
   * here, and never under an album selection (membership is not known until the albums are listed). The keyset
   * pass after the listing stays the one that decides: it marks what has no original.
   */
  async materializeEarly(
    connection: ICloudConnection,
    libraryKey: string,
    library: ICloudLibrary,
    recordIds: string[],
    transaction?: Kysely<DB>,
  ): Promise<void> {
    if (recordIds.length === 0 || connection.config.albums.length > 0) {
      return;
    }
    await this.active(async (db) => {
      await this.materializeRows(
        db,
        connection,
        libraryKey,
        library,
        sql`"recordId" = ANY(${recordIds}::text[]) ORDER BY "recordId"`,
        true,
      );
    }, transaction);
  }
  private async materializeRows(
    db: Kysely<DB>,
    connection: ICloudConnection,
    libraryKey: string,
    library: ICloudLibrary,
    selection: RawBuilder<unknown>,
    early: boolean,
  ) {
    const { rows } = await sql<{
      recordName: string;
      recordType: string;
      recordChangeTag: string;
      fields: Record<string, unknown>;
      master: {
        recordName: string;
        recordType: string;
        recordChangeTag: string;
        fields: Record<string, unknown>;
      } | null;
    }>`
        SELECT a."recordId" AS "recordName", a."recordType", a.revision AS "recordChangeTag", a.fields,
          CASE WHEN m."recordId" IS NULL THEN NULL ELSE jsonb_build_object('recordName',m."recordId",'recordType',m."recordType",'recordChangeTag',m.revision,'fields',m.fields) END AS master
        FROM (
          SELECT * FROM public.icloud_record
          WHERE "connectionId" = ${connection.id}::uuid AND "libraryKey" = ${libraryKey} AND "recordType" = 'CPLAsset'
            AND NOT deleted AND ${selection}
        ) a LEFT JOIN public.icloud_record m ON m."connectionId" = a."connectionId"
          AND m."libraryKey" = a."libraryKey" AND m."recordId" = a."masterId" AND NOT m.deleted
        ${early ? sql`WHERE m."recordId" IS NOT NULL` : sql``}
        ORDER BY a."recordId"`.execute(db);
    // A few statements for the batch, not several a photo: this runs under the connection's row lock (see savePage).
    let allowedAssets: Set<string> | undefined;
    if (connection.config.albums.length > 0 && rows.length > 0) {
      const { rows: members } = await sql<{ sourceAssetId: string }>`
        SELECT DISTINCT "sourceAssetId"
        FROM public.icloud_membership
        WHERE "connectionId" = ${connection.id}::uuid
          AND "libraryKey" = ${libraryKey}
          AND "sourceAssetId" = ANY(${rows.map((row) => row.recordName)}::text[])
          AND "sourcePresent"
          AND ("libraryKey" || ':' || "sourceAlbumId") = ANY(${connection.config.albums}::text[])
      `.execute(db);
      allowedAssets = new Set(members.map(({ sourceAssetId }) => sourceAssetId));
    }
    const unsupported: string[] = [];
    const resources = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const normalized = resourcesForICloudAsset(row, row.master ?? undefined);
      // FL-1955: the kinds iCloud's Media Types give this photo, read from its fields, for the metadata reconciler to add
      const mediaKinds = icloudMediaKinds(row.fields);
      if (normalized.length === 0 && !early) {
        unsupported.push(row.recordName);
      }
      if (allowedAssets && !allowedAssets.has(row.recordName)) {
        continue;
      }
      const materializable = filterMaterializableICloudResources(
        connection.config,
        normalized,
        this.editedLivePhotoPairingByConnection.get(connection.id) !== false,
      );
      for (const resource of materializable) {
        // the same item twice in one batch: the later copy wins, as it did when each was written in turn
        resources.set(JSON.stringify([resource.sourceAssetId, resource.resourceKey, resource.fingerprint]), {
          sourceAssetId: resource.sourceAssetId,
          recordId: resource.recordId,
          resourceKey: resource.resourceKey,
          role: resource.role,
          fingerprint: resource.fingerprint,
          source: { ...resource.source, ...(mediaKinds.length > 0 && { mediaKinds }), current: true },
          expectedSize: resource.expectedSize,
        });
      }
    }
    if (unsupported.length > 0) {
      await sql`UPDATE public.icloud_record SET fields=fields || '{"__icloudUnsupported":"no_original_or_render_descriptor"}'::jsonb
          WHERE "connectionId"=${connection.id}::uuid AND "libraryKey"=${libraryKey} AND "recordId" = ANY(${unsupported}::text[])`.execute(
        db,
      );
    }
    if (rows.length > 0) {
      const assetIds = rows.map((row) => row.recordName);
      if (resources.size === 0) {
        await sql`UPDATE public.icloud_resource SET source=source || '{"current":false}'::jsonb
            WHERE "connectionId"=${connection.id}::uuid AND "libraryKey"=${libraryKey}
              AND "sourceAssetId" = ANY(${assetIds}::text[]) AND "auditRequestId" IS NULL
              AND coalesce((source->>'current')::boolean, true)`.execute(db);
      } else {
        // Only retire renditions that actually disappeared from this asset instead of flipping every current row
        // false and back to true on every batch, which locked rows against concurrent downloads.
        const keep = resources
          .values()
          .map((item) => ({
            sourceAssetId: item.sourceAssetId,
            resourceKey: item.resourceKey,
            fingerprint: item.fingerprint,
          }))
          .toArray();
        await sql`UPDATE public.icloud_resource r SET source = r.source || '{"current":false}'::jsonb
            WHERE r."connectionId"=${connection.id}::uuid AND r."libraryKey"=${libraryKey}
              AND r."sourceAssetId" = ANY(${assetIds}::text[]) AND r."auditRequestId" IS NULL
              AND coalesce((r.source->>'current')::boolean, true)
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(keep)}::text::jsonb)
                  AS k("sourceAssetId" text, "resourceKey" text, fingerprint text)
                WHERE k."sourceAssetId" = r."sourceAssetId"
                  AND k."resourceKey" = r."resourceKey"
                  AND k.fingerprint = r.fingerprint
              )`.execute(db);
      }
    }
    if (resources.size > 0) {
      await sql`INSERT INTO public.icloud_resource ("connectionId","ownerId","libraryKey",library,"sourceAssetId","recordId","resourceKey",role,fingerprint,source,"expectedSize")
          SELECT ${connection.id}::uuid,${connection.ownerId}::uuid,${libraryKey},${library}::jsonb,
            x."sourceAssetId",x."recordId",x."resourceKey",x.role,x.fingerprint,x.source,x."expectedSize"
          FROM jsonb_to_recordset(${JSON.stringify(resources.values().toArray())}::text::jsonb)
            AS x("sourceAssetId" text,"recordId" text,"resourceKey" text,role text,fingerprint text,source jsonb,"expectedSize" bigint)
          ON CONFLICT ("connectionId","libraryKey","sourceAssetId","resourceKey",fingerprint) WHERE "auditRequestId" IS NULL
          DO UPDATE SET
            source = excluded.source
              || CASE WHEN public.icloud_resource.source ? '_sync' THEN jsonb_build_object('_sync',public.icloud_resource.source->'_sync') ELSE '{}'::jsonb END
              || CASE WHEN public.icloud_resource.source ? 'repairRequested' THEN jsonb_build_object('repairRequested',public.icloud_resource.source->'repairRequested') ELSE '{}'::jsonb END,
            "expectedSize" = excluded."expectedSize",
            "updatedAt" = now()
          WHERE public.icloud_resource.source IS DISTINCT FROM (
              excluded.source
              || CASE WHEN public.icloud_resource.source ? '_sync' THEN jsonb_build_object('_sync',public.icloud_resource.source->'_sync') ELSE '{}'::jsonb END
              || CASE WHEN public.icloud_resource.source ? 'repairRequested' THEN jsonb_build_object('repairRequested',public.icloud_resource.source->'repairRequested') ELSE '{}'::jsonb END
            )
            OR public.icloud_resource."expectedSize" IS DISTINCT FROM excluded."expectedSize"`.execute(db);
    }
    return rows;
  }
  async saveAlbums(
    connectionId: string,
    libraryKey: string,
    records: ICloudRecord[],
    transaction?: Kysely<DB>,
  ): Promise<void> {
    await this.active(async (db) => {
      // one statement for the page; an album listed twice ends as its later copy
      const albums = new Map<string, NonNullable<ReturnType<typeof parseICloudAlbum>>>();
      for (const row of records) {
        const album = parseICloudAlbum({ ...row, fields: row.fields ?? {} });
        if (album) {
          albums.set(album.sourceId, album);
        }
      }
      if (albums.size > 0) {
        await sql`INSERT INTO public.icloud_album ("connectionId","libraryKey","sourceId","parentSourceId",name,deleted,source)
          SELECT ${connectionId}::uuid,${libraryKey},x."sourceId",x."parentSourceId",x.name,x.deleted,x.source
          FROM jsonb_to_recordset(${JSON.stringify(albums.values().toArray())}::text::jsonb)
            AS x("sourceId" text,"parentSourceId" text,name text,deleted boolean,source jsonb)
          ON CONFLICT ("connectionId","libraryKey","sourceId") DO UPDATE SET "parentSourceId"=excluded."parentSourceId",name=excluded.name,deleted=excluded.deleted,
            source=excluded.source || CASE WHEN public.icloud_album.source ? '_sync' THEN jsonb_build_object('_sync',public.icloud_album.source->'_sync') ELSE '{}'::jsonb END`.execute(
          db,
        );
      }
    }, transaction);
  }
  /**
   * FL-1954: album and photo-in-album changes from the change feed. Albums go through `saveAlbums`; an album
   * hard-deleted in iCloud comes with only its name. A relation sets just its own membership present or absent:
   * the change feed never marks other memberships absent (only a complete full listing does). A new membership
   * takes the snapshot of its album's listing in progress, if any, so that listing does not count it absent.
   */
  async saveAlbumChanges(connectionId: string, libraryKey: string, records: ICloudRecord[], transaction?: Kysely<DB>) {
    await this.active(async (db) => {
      // Only albums the listing could reach: under the library root, or under an album already known (or placed
      // earlier on this page). Others, such as Photos projects under the project root, the listing never shows.
      const candidates = records.filter((record) => record.recordType === 'CPLAlbum');
      const known = new Set(
        candidates.length === 0
          ? []
          : await sql<{
              sourceId: string;
            }>`SELECT "sourceId" FROM public.icloud_album WHERE "connectionId"=${connectionId}::uuid
              AND "libraryKey"=${libraryKey} AND "sourceId"=ANY(${candidates.map((record) => record.recordName)}::text[])
              UNION SELECT "sourceId" FROM public.icloud_album WHERE "connectionId"=${connectionId}::uuid AND "libraryKey"=${libraryKey}
              AND "sourceId"=ANY(${candidates.map((record) => String((record.fields?.parentId as { value?: unknown } | undefined)?.value ?? ''))}::text[])`
              .execute(db)
              .then(({ rows }) => rows.map((row) => row.sourceId)),
      );
      const albums: ICloudRecord[] = [];
      for (let placed = true; placed;) {
        placed = false;
        for (const record of candidates) {
          const parent = (record.fields?.parentId as { value?: unknown } | undefined)?.value;
          if (
            !albums.includes(record) &&
            (known.has(record.recordName) ||
              parent === undefined ||
              parent === '' ||
              parent === '----Root-Folder----' ||
              (typeof parent === 'string' && known.has(parent)))
          ) {
            albums.push(record);
            known.add(record.recordName);
            placed = true;
          }
        }
      }
      if (albums.length > 0) {
        await this.saveAlbums(connectionId, libraryKey, albums, db);
      }
      const gone = records.filter((record) => record.deleted && !record.recordType).map((record) => record.recordName);
      if (gone.length > 0) {
        await sql`UPDATE public.icloud_album SET deleted=true WHERE "connectionId"=${connectionId}::uuid
          AND "libraryKey"=${libraryKey} AND "sourceId"=ANY(${gone}::text[]) AND NOT deleted`.execute(db);
      }
      // a relation changed twice on one page ends as its later change
      const relations = new Map<string, NonNullable<ReturnType<typeof parseICloudRelation>>>();
      for (const record of records) {
        const relation = parseICloudRelation({ ...record, fields: record.fields ?? {} });
        if (relation) {
          relations.set(`${relation.sourceAlbumId}\n${relation.sourceAssetId}`, relation);
        }
      }
      if (relations.size > 0) {
        await sql`INSERT INTO public.icloud_membership ("connectionId","libraryKey","sourceAlbumId","sourceAssetId","snapshotId","sourcePresent")
          SELECT ${connectionId}::uuid,${libraryKey},x."sourceAlbumId",x."sourceAssetId",
            coalesce((SELECT c."snapshotId" FROM public.icloud_checkpoint c WHERE c."connectionId"=${connectionId}::uuid
              AND c.scope='memberships:' || ${libraryKey} || ':' || x."sourceAlbumId"),gen_random_uuid()),x.present
          FROM jsonb_to_recordset(${JSON.stringify(relations.values().toArray())}::text::jsonb)
            AS x("sourceAlbumId" text,"sourceAssetId" text,present boolean)
          ON CONFLICT ("connectionId","libraryKey","sourceAlbumId","sourceAssetId") DO UPDATE SET "sourcePresent"=excluded."sourcePresent",
            "snapshotId"=coalesce((SELECT c."snapshotId" FROM public.icloud_checkpoint c WHERE c."connectionId"=${connectionId}::uuid
              AND c.scope='memberships:' || ${libraryKey} || ':' || excluded."sourceAlbumId"),public.icloud_membership."snapshotId")`.execute(
          db,
        );
      }
    }, transaction);
  }
  async saveMembershipPage(
    connectionId: string,
    libraryKey: string,
    albumId: string,
    records: ICloudRecord[],
    snapshotId: string,
    complete: boolean,
    transaction?: Kysely<DB>,
  ) {
    await this.active(async (db) => {
      const members = [
        ...new Set(
          records.filter((record) => record.recordType === 'CPLAsset' && !record.deleted).map((r) => r.recordName),
        ),
      ];
      if (members.length > 0) {
        await sql`INSERT INTO public.icloud_membership ("connectionId","libraryKey","sourceAlbumId","sourceAssetId","snapshotId","sourcePresent")
          SELECT ${connectionId}::uuid,${libraryKey},${albumId},unnest(${members}::text[]),${snapshotId}::uuid,true
          ON CONFLICT ("connectionId","libraryKey","sourceAlbumId","sourceAssetId") DO UPDATE SET "snapshotId"=excluded."snapshotId","sourcePresent"=true`.execute(
          db,
        );
      }
      if (complete) {
        await sql`UPDATE public.icloud_membership SET "sourcePresent"=false WHERE "connectionId"=${connectionId}::uuid
          AND "libraryKey"=${libraryKey} AND "sourceAlbumId"=${albumId} AND "snapshotId" <> ${snapshotId}::uuid`.execute(
          db,
        );
      }
    }, transaction);
  }
  async resource(id: string): Promise<ICloudResource | undefined> {
    return await sql<ICloudResource>`SELECT *,"expectedSize"::float8 AS "expectedSize" FROM public.icloud_resource WHERE id=${id}::uuid`
      .execute(this.db)
      .then((result) => result.rows[0]);
  }
  async receipts(connectionId: string, ownerId: string) {
    const { rows } = await sql<{
      assetId: string;
      resourceId: string;
      outcome: string;
      fileName: string;
    }>`SELECT r."assetId",r.id AS "resourceId",r.verification->>'outcome' AS outcome,a."originalFileName" AS "fileName"
      FROM public.icloud_resource r JOIN public.asset a ON a.id=r."assetId" AND a."ownerId"=r."ownerId"
      WHERE r."connectionId"=${connectionId}::uuid AND r."ownerId"=${ownerId}::uuid AND r."auditRequestId" IS NULL AND a.visibility <> 'hidden'
        AND NOT EXISTS (SELECT 1 FROM asset_lock l WHERE l."assetId"=a.id)
        AND a."deletedAt" IS NULL AND r.verification->>'outcome' IS NOT NULL AND r.status IN ('committed','finalized')
      ORDER BY r."updatedAt" DESC,r.id LIMIT 100`.execute(this.db);
    return rows;
  }
  async initializeCheckpoint(
    connectionId: string,
    scope: string,
    snapshotId: string,
    transaction?: Kysely<DB>,
  ): Promise<void> {
    await this.active(async (db) => {
      await sql`INSERT INTO public.icloud_checkpoint ("connectionId",scope,"snapshotId")
      VALUES (${connectionId}::uuid,${scope},${snapshotId}::uuid) ON CONFLICT DO NOTHING`.execute(db);
    }, transaction);
  }
  async hasPending(connectionId: string): Promise<boolean> {
    return (
      (await sql`SELECT 1 FROM public.icloud_resource WHERE "connectionId"=${connectionId}::uuid
      AND "auditRequestId" IS NULL AND status IN ('pending','retry','staging','validated','promoted','committed')
      AND (status='committed' OR coalesce((source->>'current')::boolean,true)) LIMIT 1`
        .execute(this.db)
        .then((result) => result.rows.length)) > 0
    );
  }
  async retryFailures(connectionId: string, transaction?: Kysely<DB>): Promise<void> {
    await this.active(async (db) => {
      await sql`UPDATE public.icloud_run SET counts=counts-'transportAttempts'-'cursorResets' WHERE "connectionId"=${connectionId}::uuid AND status='running'`.execute(
        db,
      );
      await sql`UPDATE public.icloud_resource SET source=source #- '{_sync,relations,signature}'
        WHERE "connectionId"=${connectionId}::uuid AND "auditRequestId" IS NULL AND source#>>'{_sync,relations,status}'='needs-review'`.execute(
        db,
      );
      await sql`UPDATE public.icloud_resource SET status=CASE WHEN status='committed' THEN 'committed' ELSE 'pending' END,attempts=0,"nextAttemptAt"=NULL
      WHERE "connectionId"=${connectionId}::uuid AND "auditRequestId" IS NULL AND status IN ('failed','retry','needs-review','unsupported','committed') AND "leaseToken" IS NULL
        AND "lastError" IS DISTINCT FROM 'owner_skipped'`.execute(db);
    }, transaction);
  }
  async clearOutbox(resource: ICloudResource): Promise<void> {
    await this.active(async (db) => {
      await sql`UPDATE public.icloud_resource SET "pendingJobs"='[]'::jsonb
      WHERE id=${resource.id}::uuid AND "leaseToken"=${resource.leaseToken}::uuid AND status='committed'`.execute(db);
    });
  }
  async finalize(resource: ICloudResource, cleanup: () => Promise<void>): Promise<boolean> {
    return this.active(async (db) => {
      await lockICloudItemClaims(db as Transaction<DB>, resource.ownerId, [resource.sourceAssetId]);
      const { rows } = await sql`SELECT id FROM public.icloud_resource WHERE id=${resource.id}::uuid
        AND "ownerId"=${resource.ownerId}::uuid AND "sourceAssetId"=${resource.sourceAssetId}
        AND "leaseToken"=${resource.leaseToken}::uuid AND "leaseExpiresAt">now() AND status='committed'
        AND "auditRequestId" IS NULL AND NOT coalesce(verification ? 'auditValidationInputs',false) AND "pendingJobs"='[]'::jsonb FOR UPDATE`.execute(
        db,
      );
      if (rows.length === 0) {
        return false;
      }
      await cleanup();
      await sql`UPDATE public.icloud_resource SET status='finalized',"reservedBytes"=0,"leaseToken"=NULL,"stagingPath"=NULL,
        "leaseExpiresAt"=NULL,"lastError"=NULL,source=source - 'repairRequested',"updatedAt"=now() WHERE id=${resource.id}::uuid`.execute(
        db,
      );
      // FL-296: the item's source identity, so a device knows the server has it; the item's claim
      // goes with its last resource
      await recordSyncIdentity(db, resource.id);
      await releaseSyncClaim(db, resource.id);
      return true;
    });
  }
  /**
   * Non-current items left in pending/retry/staging with an unfinished partial (never verified or committed)
   * can be retired safely so excluding an item from sync selection does not trap shared staging capacity.
   */
  async listAbandonedPartials(connectionId: string, after?: string): Promise<ICloudResource[]> {
    return sql<ICloudResource>`SELECT *,"expectedSize"::float8 AS "expectedSize" FROM public.icloud_resource
      WHERE "connectionId"=${connectionId}::uuid AND "auditRequestId" IS NULL
        AND NOT coalesce(verification ? 'auditValidationInputs',false)
        AND NOT coalesce((source->>'current')::boolean,true)
        AND status IN ('pending','retry','staging') AND "stagingPath" IS NOT NULL
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt"<now())
        ${after ? sql`AND id > ${after}::uuid` : sql``}
      ORDER BY id LIMIT 100`
      .execute(this.db)
      .then(({ rows }) => rows);
  }
  async releaseAbandonedPartial(resource: ICloudResource, cleanup: () => Promise<boolean>): Promise<void> {
    await this.active(async (db) => {
      const { rows } = await sql<{ id: string }>`SELECT id FROM public.icloud_resource
        WHERE id=${resource.id}::uuid AND "connectionId"=${resource.connectionId}::uuid
          AND "auditRequestId" IS NULL AND NOT coalesce(verification ? 'auditValidationInputs',false)
          AND NOT coalesce((source->>'current')::boolean,true)
          AND status IN ('pending','retry','staging') AND "stagingPath" IS NOT NULL
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt"<now())
        FOR UPDATE SKIP LOCKED`.execute(db);
      if (rows.length === 0) {
        return;
      }
      if (await cleanup()) {
        await sql`UPDATE public.icloud_resource SET "stagingPath"=NULL,"reservedBytes"=0,"leaseToken"=NULL,
          "leaseExpiresAt"=NULL,"updatedAt"=now() WHERE id=${resource.id}::uuid`.execute(db);
      }
    });
  }
  /**
   * FL-296: a device holds this item's claim, so the sync waits (no attempt counted) and looks again
   * when the claim runs out; by then the device's upload is usually there to reuse. An item that lost a wait
   * for a database lock is handed back the same way, with that as its `reason`, and keeps its staged file.
   */
  async waitForClaim(resource: ICloudResource, until: Date, reason = 'icloud_claimed'): Promise<void> {
    await this.active(async (db) => {
      await sql`UPDATE public.icloud_resource SET status = 'pending', "lastError" = ${reason},
        "leaseToken" = NULL, "leaseExpiresAt" = NULL,
        "reservedBytes" = CASE WHEN "stagingPath" IS NULL THEN 0 ELSE "reservedBytes" END,
        "nextAttemptAt" = ${until}, "updatedAt" = now()
        WHERE id = ${resource.id}::uuid AND "leaseToken" = ${resource.leaseToken}::uuid
          AND ("auditRequestId" IS NULL OR EXISTS (SELECT 1 FROM public.icloud_identity_audit q
            WHERE q.id="auditRequestId" AND q."ownerId"=public.icloud_resource."ownerId"
              AND q."connectionId"=public.icloud_resource."connectionId" AND q.purpose='manual-session'))
          AND NOT coalesce(verification ? 'auditValidationInputs',false)`.execute(db);
    });
  }
  async defer(connectionId: string, ownerId: string, reason: string, retryAfterSeconds?: number): Promise<void> {
    await this.active(async (db) => {
      if (reason === 'rate_limited') {
        // Apple asking for a pause is not a fault: when Apple supplies a Retry-After duration, honor it
        // (with small jitter to avoid thundering herds); otherwise double the wait while throttling persists
        // (to about an hour), reset after three hours without any, and never stop the connection.
        const { rows } = await sql<{
          attempts: number;
        }>`UPDATE public.icloud_run SET counts=counts||jsonb_build_object('rateLimitedAt',extract(epoch from now()),'rateLimits',
            CASE WHEN (counts->>'rateLimitedAt')::float8 > extract(epoch from now())-10800
              THEN least(coalesce((counts->>'rateLimits')::int,0),5)+1 ELSE 1 END)
          WHERE "connectionId"=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND status='running'
          RETURNING (counts->>'rateLimits')::int AS attempts`.execute(db);
        const retryAfter =
          typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
            ? Math.min(3600, Math.max(1, Math.trunc(retryAfterSeconds)))
            : undefined;
        if (retryAfter !== undefined) {
          await sql`UPDATE public.icloud_connection SET "lastError"=${reason},
            "nextRunAt"=now()+interval '1 second'*${retryAfter}::int*(1+random()*0.15)
            WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state NOT IN ('paused','disconnected')`.execute(
            db,
          );
          return;
        }
        await sql`UPDATE public.icloud_connection SET "lastError"=${reason},
          "nextRunAt"=now()+interval '1 minute'*power(2,${rows[0]?.attempts ?? 1}::int)*(0.75+random()*0.5)
          WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state NOT IN ('paused','disconnected')`.execute(
          db,
        );
        return;
      }
      const { rows } = await sql<{
        attempts: number;
      }>`UPDATE public.icloud_run SET counts=jsonb_set(counts,'{transportAttempts}',to_jsonb(coalesce((counts->>'transportAttempts')::int,0)+1))
        WHERE "connectionId"=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND status='running'
        RETURNING (counts->>'transportAttempts')::int AS attempts`.execute(db);
      const attempts = rows[0]?.attempts ?? 8;
      await sql`UPDATE public.icloud_connection SET state=CASE WHEN ${attempts}<8 AND "encryptedSession" IS NOT NULL THEN 'connected' ELSE 'error' END,
        "lastError"=${reason},"nextRunAt"=now()+interval '1 minute'*least(1440,power(2,${attempts}))*(0.75+random()*0.5)
        WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state NOT IN ('paused','disconnected')`.execute(
        db,
      );
    });
  }
  /** downloads are getting through again, so `defer` counts its failures from the start. */
  async transportRecovered(connectionId: string): Promise<void> {
    await sql`UPDATE public.icloud_run SET counts=counts-'transportAttempts'
      WHERE "connectionId"=${connectionId}::uuid AND status='running' AND counts ? 'transportAttempts'`.execute(
      this.db,
    );
  }
  async refreshResource(resource: ICloudResource): Promise<void> {
    await this.active(async (db) => {
      const { rows } = await sql`SELECT id FROM public.icloud_connection WHERE id=${resource.connectionId}::uuid
        AND "ownerId"=${resource.ownerId}::uuid AND state='connected' FOR UPDATE`.execute(db);
      if (rows.length === 0) {
        return;
      }
      // Keep the old rendition and its staging reservation; a refreshed manifest decides its successor. The
      // change feed is read on from its token, which brings the changed photo, and the library's items are
      // worked out again. The listing itself stays: one edited photo must not list a whole library twice over.
      // FL-1956: a Shared Album's membership is written from its feed, so it is written again with it.
      // ponytail: if Apple ever reports a change the feed does not carry, the item fails after its retries;
      // "look through iCloud again" lists in full.
      await sql`DELETE FROM public.icloud_checkpoint WHERE "connectionId"=${resource.connectionId}::uuid
        AND scope IN (${`materialize:${resource.libraryKey}`},'inventory-complete',
          ${`memberships:${resource.libraryKey}:${COLLECTION_ALBUM}`})`.execute(db);
      await sql`UPDATE public.icloud_checkpoint SET complete=false WHERE "connectionId"=${resource.connectionId}::uuid
        AND scope=${`changes:${resource.libraryKey}`}`.execute(db);
      await sql`UPDATE public.icloud_connection SET "lastError"='resource_changed',"nextRunAt"=now()+interval '5 minutes'
        WHERE id=${resource.connectionId}::uuid`.execute(db);
    });
  }
  async invalidateCursor(connectionId: string, ownerId: string): Promise<void> {
    await this.active(async (db) => {
      const { rows } = await sql<{
        attempts: number;
      }>`UPDATE public.icloud_run SET counts=jsonb_set(counts,'{cursorResets}',to_jsonb(coalesce((counts->>'cursorResets')::int,0)+1))
        WHERE "connectionId"=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND status='running'
        RETURNING (counts->>'cursorResets')::int AS attempts`.execute(db);
      const attempts = rows[0]?.attempts ?? 3;
      if (attempts <= 2) {
        await sql`DELETE FROM public.icloud_checkpoint WHERE "connectionId"=${connectionId}::uuid`.execute(db);
      }
      await sql`UPDATE public.icloud_connection SET state=${attempts <= 2 ? 'connected' : 'error'},"lastError"='invalid_change_token',
        "nextRunAt"=now()+interval '5 minutes' WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected'`.execute(
        db,
      );
    });
  }
  /** With `attempt`, only while that sign-in step is the latest: its failure says nothing about a newer one. */
  async block(
    connectionId: string,
    ownerId: string,
    state: string,
    reason: string,
    attempt?: ICloudAuthAttempt,
  ): Promise<void> {
    await this.active(async (db) => {
      // FL-1872: the notification below needs a key-share lock on the owner (its foreign key). Recovery and the
      // weekly check lock the owner and then the connection, so the owner is taken first here too: taking it
      // after the connection deadlocked with them, and the connection was then never marked.
      await db.selectFrom('user').select('id').where('id', '=', ownerId).forKeyShare().execute();
      const { rows } = await sql<
        ICloudAuthAttempt & { state: string }
      >`SELECT state,"authAttempts","authRetryAt" FROM public.icloud_connection WHERE id=${connectionId}::uuid
        AND "ownerId"=${ownerId}::uuid FOR UPDATE`.execute(db);
      if (!rows[0] || ['paused', 'disconnected'].includes(rows[0].state)) {
        return;
      }
      if (attempt && !isLatestAuth(rows[0], attempt)) {
        return;
      }
      await sql`UPDATE public.icloud_connection SET state=${state},"lastError"=${reason},"nextRunAt"=NULL WHERE id=${connectionId}::uuid`.execute(
        db,
      );
      if (rows[0].state !== state) {
        await db
          .insertInto('notification')
          .values({
            userId: ownerId,
            type: NotificationType.Custom,
            level: NotificationLevel.Warning,
            title: 'iCloud Photos Sync needs attention',
            description: 'Open Utilities → iCloud Photos Sync to review the connection and continue synchronization.',
          })
          .execute();
      }
    });
  }
  async completeRun(connection: ICloudConnection): Promise<void> {
    const counts = await this.counts(connection.id);
    await this.active(async (db) => {
      const partial = ['failed', 'needs-review', 'unsupported', 'retry'].some((key) => (counts[key] ?? 0) > 0);
      await sql`UPDATE public.icloud_run SET status=${partial ? 'partial' : 'complete'},counts=${counts}::jsonb,"finishedAt"=now()
        WHERE "connectionId"=${connection.id}::uuid AND status='running'`.execute(db);
      // FL-518: the next check is the next overnight run; a finished run leaves no back-off behind.
      await sql`UPDATE public.icloud_connection SET "nextRunAt"=NULL
        WHERE id=${connection.id}::uuid AND state='connected'`.execute(db);
    });
  }
}
