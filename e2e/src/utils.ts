/* eslint-disable unicorn/no-top-level-assignment-in-function */
import {
  AssetMediaCreateDto,
  AssetMediaResponseDto,
  AssetMediaSize,
  AssetMediaStatus,
  AssetResponseDto,
  AssetVisibility,
  CreateAlbumDto,
  CreateLibraryDto,
  JobCreateDto,
  LookDesign,
  MaintenanceAction,
  ManualJobName,
  MetadataSearchDto,
  Permission,
  PersonCreateDto,
  QueueCommandDto,
  QueueName,
  QueuesResponseLegacyDto,
  SharedLinkCreateDto,
  UpdateLibraryDto,
  UserAdminCreateDto,
  UserPreferencesUpdateDto,
  ValidateLibraryDto,
  cancelMediaOperation,
  createAlbum,
  createApiKey,
  createJob,
  createLibrary,
  createPartner,
  createPerson,
  createSharedLink,
  createStack,
  createUserAdmin,
  deleteAssets,
  deleteConfigCredential,
  deleteDatabaseBackup,
  emptyQueue,
  getAssetInfo,
  getConfig,
  getConfigCredentials,
  getConfigDefaults,
  getQueue,
  getQueues,
  getRemoteAccess,
  listDatabaseBackups,
  login,
  removeRemoteHostname,
  runQueueCommandLegacy,
  scanLibrary,
  searchAssets,
  setBaseUrl,
  setMaintenanceMode,
  signUpAdmin,
  tagAssets,
  updateAdminOnboarding,
  updateAlbumUser,
  updateAssets,
  updateConfig,
  updateLibrary,
  updateMyPreferences,
  updateRemoteAccess,
  updateUserPreferencesAdmin,
  upsertTags,
  validate,
  viewAsset,
} from '@frameleaf/sdk';
import { type BrowserContext, type Route } from '@playwright/test';
import { exec } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { io, type Socket } from 'socket.io-client';
import { amendBackupFixture } from 'src/backup-fixture.js';
import { executeCommand } from 'src/command.js';
import { loginDto, signupDto } from 'src/fixtures.js';
import { makeRandomImage } from 'src/generators.js';
import { ownedWait, settlePendingWaits } from 'src/harness-context.js';
import { assertResetExecutionsStopped, drainAfterExecutorStop } from 'src/harness-reset-executions.mjs';
import {
  resetLockSettings,
  resetWhilePaused,
  retryResetTransaction,
  type QueuePauseSnapshot,
} from 'src/harness-reset.js';
import {
  EventJournal,
  pollRequest,
  requestOnce,
  waitUntil,
  withDeadline,
  type EventType,
  type WaitContext,
} from 'src/harness-wait.js';
import request from 'supertest';
import { playwrightDbHost, playwrightDbPort, playwrightHost, playwriteBaseUrl } from '../playwright.config';

export type { Emitter } from '@socket.io/component-emitter';

type EventWaitOptions = { event: EventType; id?: string; total?: number; timeout?: number; signal?: AbortSignal };
type AdminInitOptions = { onboarding?: boolean };
type UploadPayload = { bytes?: Buffer; filename: string };
type SessionEntry = { token: string; hashed: Buffer };
type UnfinishedMediaOperationRow = {
  id: string;
  ownerId: string;
  kind: string;
  settings?: { edit?: string };
  status: string;
  cancelRequestedAt: Date | null;
  claimed: boolean;
  remotePending: boolean;
};

const SERVER_CONTAINER = 'immich-e2e-server';
const COOKIE_EXPIRY_UNIX = 2_058_028_213;
const UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TABLE_NAME_PATTERN = /^[a-z_]+$/;
const LOCK_CONTENTION_PATTERN =
  /^waiting for ShareLock on transaction \d+\nwhile updating tuple \(\d+,\d+\) in relation "job"$/;
const TERMINAL_OP_STATUSES = new Set(['completed', 'cancelled', 'failed']);
const NON_CANCELLABLE_QUICK_EDITS = new Set(['photo_edit', 'video_edit', 'video_export']);
const FAILED_PARTNER_JOB_STATES = new Set(['failed', 'needs_attention', 'blocked', 'cancelled']);
const TRANSPARENT_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const DEFAULT_RESET_TABLES = [
  'stack',
  'library',
  'shared_link',
  'person',
  'person_group',
  'cluster_group',
  'album',
  'asset',
  'asset_face',
  'activity',
  'api_key',
  'session',
  'user',
  'system_metadata',
  'tag',
  'integrity_report',
];

const RESETTABLE_METADATA_KEYS = [
  'admin-onboarding',
  'backup-restore-verification',
  'camera-details-state',
  'facial-recognition-state',
  'frameleaf-cloud-backup',
  'frameleaf-cloud-description-estimates',
  'frameleaf-cloud-description-queue',
  'frameleaf-cloud-link',
  'frameleaf-cloud-migration-notice',
  'frameleaf-cloud-ml-job-estimates',
  'frameleaf-license',
  'frameleaf-ml-suspension',
  'frameleaf-ml-wallet',
  'frameleaf-pricing',
  'frameleaf-remote-access',
  'frameleaf-remote-access-test',
  'frameleaf-service-discovery',
  'frameleaf-setup',
  'hardware-check',
  'identical-files',
  'integrity-check-runs',
  'integrity-checksum-checkpoint',
  'landmark-inference-state',
  'locked-detections-state',
  'maintenance-mode',
  'memories-state',
  'system-config-history',
  'version-check-state',
];

const SCAN_WAIT_QUEUES: QueueName[] = [
  QueueName.Library,
  QueueName.Sidecar,
  QueueName.MetadataExtraction,
  QueueName.StorageTemplateMigration,
  QueueName.ThumbnailGeneration,
  QueueName.VideoConversion,
];

const ASSET_READY_BASE_QUEUES: QueueName[] = [
  QueueName.MetadataExtraction,
  QueueName.StorageTemplateMigration,
  QueueName.ThumbnailGeneration,
];

const databaseUrl = `postgres://postgres:postgres@${playwrightDbHost}:${playwrightDbPort}/frameleaf`;

export const baseUrl = playwriteBaseUrl;
export const shareUrl = `${baseUrl}/share`;
export const app = `${baseUrl}/api`;
export const testAssetDir = resolve(import.meta.dirname, '../test-assets');
export const testAssetDirInternal = '/test-assets';
export const tempDir = tmpdir();
export const specialCharStrings = ["'", '"', ',', '{', '}', '*'];
export const TEN_TIMES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

export const asBearerAuth = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });
export const asKeyAuth = (key: string) => ({ 'x-api-key': key });

export const immichCli = (args: string[]) =>
  executeCommand(
    process.execPath,
    [resolve(import.meta.dirname, '../../packages/cli/bin/immich'), '-d', `/${tempDir}/immich/`, ...args],
    { cwd: '../packages/cli' },
  ).promise;

export const dockerExec = (args: string[]) =>
  executeCommand('docker', ['exec', '-i', SERVER_CONTAINER, '/bin/bash', '-c', args.join(' ')]);

export const immichAdmin = (args: string[]) => dockerExec([`frameleaf-admin ${args.join(' ')}`]);

const runExec = promisify(exec);
const eventJournal = new EventJournal();

let sharedDbClient: pg.Client | null = null;
let pendingDbConnect: Promise<pg.Client> | undefined;
let resetInFlight = false;
let priorResetError: unknown;

const defaultQueueBudgetMs = () => (process.env.CI ? 60_000 : 10_000);

const isRetryableDbError = (err: unknown): boolean => {
  const details = err as NodeJS.ErrnoException & { code?: string; message?: string };
  const msg = details?.message ?? '';
  return (
    details?.code === '40P01' ||
    details?.code === 'ECONNREFUSED' ||
    details?.code === 'ECONNRESET' ||
    msg.includes('Connection terminated unexpectedly') ||
    msg.includes('connect ECONNREFUSED')
  );
};

const recordSocketEvent = (event: EventType, id: string) => {
  eventJournal.add(event, id);
};

const fetchQueueState = async (accessToken: string, name: QueueName, ctx: WaitContext) => {
  ctx.remaining();
  const queueInfo = await getQueue({ name }, { headers: asBearerAuth(accessToken), signal: ctx.signal });
  ctx.remaining();
  if (typeof queueInfo.hasUnfinishedWork !== 'boolean') {
    throw new TypeError(`Queue ${name} did not report authoritative unfinished work`);
  }
  return queueInfo;
};

const fetchAllQueueStates = async (accessToken: string, ctx: WaitContext) => {
  ctx.remaining();
  const list = await getQueues({ headers: asBearerAuth(accessToken), signal: ctx.signal });
  ctx.remaining();
  const expectedNames = Object.values(QueueName);
  const invalidShape =
    !Array.isArray(list) ||
    list.length !== expectedNames.length ||
    expectedNames.some((expected) => list.filter((entry) => entry?.name === expected).length !== 1) ||
    list.some((entry) => typeof entry.hasUnfinishedWork !== 'boolean');
  if (invalidShape) {
    throw new TypeError('Queues did not report complete authoritative unfinished work');
  }
  return list;
};

const waitForQueue = (accessToken: string, name: QueueName, ctx: WaitContext) =>
  waitUntil(
    ctx,
    (current) => fetchQueueState(accessToken, name, current),
    (queueInfo) => {
      if (queueInfo.hasUnfinishedWork) {
        return false;
      }
      if (queueInfo.statistics.failed > 0) {
        throw new Error(
          `Queue ${name} has ${queueInfo.statistics.failed} failed or blocked jobs; it did not complete successfully`,
        );
      }
      return true;
    },
  );

const probeMaintenanceState = async (): Promise<boolean> => {
  try {
    const res = await fetch(`${app}/server/config`);
    if (!res.ok) {
      return true;
    }
    const payload = await res.json();
    return payload.maintenanceMode === true;
  } catch {
    return true;
  }
};

const runServerContainerCmd = (cmdArgs: string[]) =>
  executeCommand('docker', ['exec', SERVER_CONTAINER, ...cmdArgs]).promise;

const createWorkBudgetContext = (outer: WaitContext) => {
  const totalBudget = outer.remaining();
  const cleanupDeadline = performance.now() + totalBudget;
  const reserveMs = Math.min(4000, Math.floor(totalBudget / 4));
  const workMs = totalBudget - reserveMs;
  const workDeadline = performance.now() + workMs;
  const workAbort = new AbortController();
  const workTimeoutError = new Error('Resetting test database timed out');

  outer.signal.addEventListener('abort', () => workAbort.abort(outer.signal.reason), { once: true });
  setTimeout(() => workAbort.abort(workTimeoutError), workMs).unref();

  const workContext: WaitContext = {
    signal: workAbort.signal,
    remaining: () => {
      if (performance.now() >= workDeadline) {
        workAbort.abort(workTimeoutError);
      }
      workAbort.signal.throwIfAborted();
      return Math.max(1, Math.ceil(workDeadline - performance.now()));
    },
  };

  const cleanupBudget = () => {
    const left = Math.floor(cleanupDeadline - performance.now());
    if (left <= 0) {
      throw new Error('Reset cleanup deadline expired');
    }
    return Math.min(2000, left);
  };

  return { workContext, cleanupBudget };
};

const runTimedQuery = async (db: pg.Client, ctx: WaitContext, sql: string, params?: unknown[]) => {
  const ms = Math.min(1000, ctx.remaining());
  await db.query(`SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $1, false)`, [
    `${ms}ms`,
  ]);
  ctx.remaining();
  return db.query(sql, params);
};

const buildTileHostHandler = (route: Route) => {
  const { pathname } = new URL(route.request().url());
  const corsHeaders = { 'access-control-allow-origin': '*' };
  const theme = pathname.includes('dark') ? 'dark' : 'light';

  if (/^\/v1\/style\/(light|dark)\.json$/.test(pathname)) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: corsHeaders,
      body: JSON.stringify({
        version: 8,
        name: `Frameleaf ${theme}`,
        glyphs: 'https://tiles.frameleaf.cloud/v1/fonts/{fontstack}/{range}.pbf',
        sprite: `https://tiles.frameleaf.cloud/v1/sprites/v4/${theme}`,
        sources: {
          protomaps: {
            type: 'vector',
            tiles: ['https://tiles.frameleaf.cloud/v1/tiles/20260926/{z}/{x}/{y}.mvt'],
            minzoom: 0,
            maxzoom: 15,
            attribution: '© OpenStreetMap contributors Protomaps',
          },
        },
        layers: [
          { id: 'background', type: 'background', paint: { 'background-color': '#cccccc' } },
          {
            id: 'earth',
            type: 'fill',
            source: 'protomaps',
            'source-layer': 'earth',
            paint: { 'fill-color': '#e2dfda' },
          },
        ],
      }),
    });
  }

  if (/^\/v1\/sprites\/v4\/(light|dark)(@2x)?\.json$/.test(pathname)) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: corsHeaders,
      body: '{}',
    });
  }

  if (/^\/v1\/sprites\/v4\/(light|dark)(@2x)?\.png$/.test(pathname)) {
    return route.fulfill({
      status: 200,
      contentType: 'image/png',
      headers: corsHeaders,
      body: Buffer.from(TRANSPARENT_PNG_BASE64, 'base64'),
    });
  }

  if (/^\/v1\/(tiles\/\d{8}\/\d+\/\d+\/\d+\.mvt|fonts\/.+\.pbf)$/.test(pathname)) {
    return route.fulfill({ status: 204, headers: corsHeaders });
  }

  return route.fulfill({ status: 404, headers: corsHeaders });
};

const connectDatabase = async (): Promise<pg.Client> => {
  if (sharedDbClient) {
    return sharedDbClient;
  }
  if (pendingDbConnect) {
    return pendingDbConnect;
  }

  const connectionTask = ownedWait('Connecting test database', 8000, async (ctx) => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      ctx.remaining();
      const candidate = new pg.Client({
        connectionString: databaseUrl,
        connectionTimeoutMillis: Math.min(1000, ctx.remaining()),
      });
      const detachIfCurrent = () => {
        if (sharedDbClient === candidate) {
          sharedDbClient = null;
        }
      };
      candidate.on('end', detachIfCurrent).on('error', detachIfCurrent);

      try {
        await candidate.connect();
        ctx.remaining();
        sharedDbClient = candidate;
        return candidate;
      } catch (error) {
        try {
          await candidate.end();
        } catch (error_) {
          throw new AggregateError([error, error_], 'Test database connection and cleanup failed', {
            cause: error_,
          });
        }
        ctx.remaining();
        if (attempt === 5 || !isRetryableDbError(error)) {
          throw error;
        }
        await delay(Math.min(500 * attempt, ctx.remaining()), undefined, { signal: ctx.signal });
      }
    }
    throw new Error('Failed to connect to database');
  });

  pendingDbConnect = connectionTask;
  try {
    return await connectionTask;
  } finally {
    if (pendingDbConnect === connectionTask) {
      pendingDbConnect = undefined;
    }
  }
};

const disconnectDatabase = async (expected?: pg.Client | null): Promise<void> => {
  const target =
    expected === undefined ? (sharedDbClient ?? (pendingDbConnect ? await pendingDbConnect : null)) : expected;
  if (!target) {
    return;
  }
  if (sharedDbClient === target) {
    sharedDbClient = null;
  }
  await target.end();
};

const drainQueues = async (
  mutate?: (db: pg.Client, context: WaitContext) => Promise<void>,
  signal?: AbortSignal,
  resetConfig = false,
): Promise<void> => {
  if (resetInFlight || priorResetError) {
    throw new Error(
      resetInFlight ? 'Another database reset is still running' : 'Previous database reset did not settle safely',
      { cause: priorResetError },
    );
  }

  resetInFlight = true;
  const startedAt = performance.now();
  let controlPhase = 'connect';
  let cleanupPhase = 'not started';
  let lastUnfinishedFlag: boolean | undefined;
  let lastBusyQueues: string[] | undefined;

  try {
    await ownedWait(
      'Resetting test database',
      // Under the 60 s hook limit. A cold CI machine still importing places needed more than 24 s.
      45_000,
      async (outer) => {
        const { workContext, cleanupBudget } = createWorkBudgetContext(outer);
        const resetDb = new pg.Client({
          connectionString: databaseUrl,
          connectionTimeoutMillis: 1000,
          statement_timeout: 1000,
          lock_timeout: 1000,
        });
        resetDb.on('error', () => {});

        const sessions = new Map<string, SessionEntry>();
        let tempAdminId: string | undefined;
        let primaryErr: unknown;
        let hadFailure = false;

        const execQuery = (ctx: WaitContext, sql: string, values?: unknown[]) =>
          runTimedQuery(resetDb, ctx, sql, values);

        const issueOwnerToken = async (ctx: WaitContext, ownerId: string): Promise<string> => {
          const cached = sessions.get(ownerId);
          if (cached) {
            return cached.token;
          }
          const rawToken = randomBytes(32).toString('hex');
          const hashedToken = createHash('sha256').update(rawToken).digest();
          sessions.set(ownerId, { token: rawToken, hashed: hashedToken });
          await execQuery(ctx, `INSERT INTO "session" ("userId", token) VALUES ($1, $2)`, [ownerId, hashedToken]);
          return rawToken;
        };

        const queryUnfinishedMediaOps = async (
          ctx: WaitContext,
          opId?: string,
        ): Promise<UnfinishedMediaOperationRow[]> => {
          const { rows } = await execQuery(
            ctx,
            `SELECT id, "ownerId", kind, settings, status, "cancelRequestedAt",
              "claimToken" IS NOT NULL AS claimed,
              "remoteJobId" IS NOT NULL AND "remoteReleasedAt" IS NULL AS "remotePending"
            FROM media_operation
            WHERE ($1::uuid IS NULL OR id = $1::uuid)
              AND (
                status NOT IN ('completed', 'cancelled', 'failed')
                OR "claimToken" IS NOT NULL
                OR ("remoteJobId" IS NOT NULL AND "remoteReleasedAt" IS NULL)
              )
            ORDER BY id
            LIMIT 251`,
            [opId ?? null],
          );
          if (rows.length > 250) {
            throw new Error('Reset refused: more than 250 unfinished media operations require owner cleanup');
          }
          return rows as UnfinishedMediaOperationRow[];
        };

        const cancelPendingMediaOps = async (ctx: WaitContext): Promise<boolean> => {
          const ops = await queryUnfinishedMediaOps(ctx);
          for (const op of ops) {
            if (TERMINAL_OP_STATUSES.has(op.status)) {
              throw new Error(
                `Reset refused: media operation ${op.id} still has ${op.remotePending ? 'unreleased remote work' : 'an unsettled worker claim'}`,
              );
            }
            if (op.cancelRequestedAt !== null) {
              continue;
            }
            try {
              await cancelMediaOperation(
                { id: op.id },
                { headers: asBearerAuth(await issueOwnerToken(ctx, op.ownerId)), signal: ctx.signal },
              );
            } catch (error) {
              let stillOpen: UnfinishedMediaOperationRow[];
              try {
                stillOpen = await queryUnfinishedMediaOps(ctx, op.id);
              } catch (error_) {
                throw new AggregateError([error, error_], `Reset could not confirm media operation ${op.id} stopped`, {
                  cause: error_,
                });
              }
              if (stillOpen.length > 0) {
                throw new Error(
                  `Reset refused: owner cancellation of media operation ${op.id} (${op.status}) was not accepted`,
                  { cause: error },
                );
              }
            }
          }
          return ops.length > 0;
        };

        try {
          await resetDb.connect();
          controlPhase = 'authenticate reset';

          const { rows: adminRows } = await execQuery(
            workContext,
            `SELECT id FROM "user" WHERE "isAdmin" AND "deletedAt" IS NULL LIMIT 1`,
          );
          let adminToken = adminRows.length > 0 ? await issueOwnerToken(workContext, adminRows[0].id) : undefined;

          const quiesceQueues = () =>
            withDeadline(
              'Quiescing test database',
              Math.min(15_000, workContext.remaining()),
              async (drainCtx) => {
                controlPhase = 'request active-job cancellation';
                let lockContentionErr: unknown;
                try {
                  await waitUntil(
                    drainCtx,
                    async () => {
                      try {
                        await execQuery(
                          drainCtx,
                          `UPDATE job SET "cancelRequestedAt" = coalesce("cancelRequestedAt", now()), "cancelReason" = 'request' WHERE state = 'active'`,
                        );
                        await execQuery(drainCtx, `SELECT pg_notify('frameleaf_jobs', '')`);
                        return true;
                      } catch (error) {
                        const pgErr = error as { code?: string; message?: string; where?: string };
                        const isRetryableRowLock =
                          pgErr?.code === '57014' &&
                          pgErr.message === 'canceling statement due to statement timeout' &&
                          LOCK_CONTENTION_PATTERN.test(pgErr.where ?? '');
                        if (!isRetryableRowLock) {
                          throw error;
                        }
                        lockContentionErr = error;
                        drainCtx.remaining();
                        return false;
                      }
                    },
                    Boolean,
                    100,
                  );
                } catch (error) {
                  if (lockContentionErr && drainCtx.signal.aborted) {
                    throw new AggregateError(
                      [error, lockContentionErr],
                      'Active-job cancellation did not settle within reset ownership',
                      { cause: error },
                    );
                  }
                  throw error;
                }

                await waitUntil(
                  drainCtx,
                  async () => {
                    controlPhase = 'cancel media operations';
                    await cancelPendingMediaOps(drainCtx);
                    controlPhase = 'confirm executor stop';

                    return drainAfterExecutorStop(
                      (sql) => execQuery(drainCtx, sql),
                      async () => {
                        if (!adminToken) {
                          controlPhase = 'inspect unauthenticated work';
                          const { rows } = await execQuery(
                            drainCtx,
                            `SELECT EXISTS (SELECT 1 FROM job WHERE state IN ('pending','waiting','active')) unfinished`,
                          );
                          if (!rows[0].unfinished && !resetConfig) {
                            const ops = await queryUnfinishedMediaOps(drainCtx);
                            return ops.length > 0;
                          }
                          tempAdminId = randomUUID();
                          await execQuery(
                            drainCtx,
                            `WITH owned_group AS (
                              INSERT INTO cluster_group (id) VALUES ($1) RETURNING id
                            ) INSERT INTO "user" (id, email, "isAdmin", "clusterGroupId")
                              SELECT id, $2, true, id FROM owned_group`,
                            [tempAdminId, `reset-${tempAdminId}@example.invalid`],
                          );
                          adminToken = await issueOwnerToken(drainCtx, tempAdminId);
                        }

                        const authHeaders = asBearerAuth(adminToken);
                        controlPhase = 'read queues before clear';
                        const initialQueues = await fetchAllQueueStates(adminToken, drainCtx);
                        lastUnfinishedFlag = initialQueues.some((q) => q.hasUnfinishedWork);
                        lastBusyQueues = initialQueues.filter((q) => q.hasUnfinishedWork).map((q) => q.name);

                        controlPhase = 'remove held work';
                        const { rows: heldRows } = await execQuery(
                          drainCtx,
                          `DELETE FROM job WHERE state IN ('pending','waiting') AND "availableAt" = 'infinity' RETURNING queue`,
                        );
                        const heldQueueNames = new Set(heldRows.map((row) => row.queue));

                        for (const q of initialQueues) {
                          if (!q.hasUnfinishedWork && q.statistics.failed === 0 && !heldQueueNames.has(q.name)) {
                            continue;
                          }
                          controlPhase = `clear queue ${q.name}`;
                          drainCtx.remaining();
                          await emptyQueue(
                            { name: q.name, queueDeleteDto: { failed: true } },
                            { headers: authHeaders, signal: drainCtx.signal },
                          );
                        }

                        controlPhase = 'read all queues';
                        const finalQueues = await fetchAllQueueStates(adminToken, drainCtx);
                        const stillUnfinished = finalQueues.some((q) => q.hasUnfinishedWork);
                        lastUnfinishedFlag = stillUnfinished;
                        lastBusyQueues = finalQueues.filter((q) => q.hasUnfinishedWork).map((q) => q.name);
                        if (stillUnfinished) {
                          return true;
                        }

                        controlPhase = 'inspect media operations';
                        const remainingOps = await queryUnfinishedMediaOps(drainCtx);
                        return remainingOps.length > 0;
                      },
                    );
                  },
                  (unfinished) => !unfinished,
                  100,
                );
              },
              workContext.signal,
            );

          // Wait for non-cancellable quick edits that already started before pausing queues.
          const trackedEdits = new Set<string>();
          controlPhase = 'settle non-cancellable edits before pausing';
          await waitUntil(
            workContext,
            async () => {
              const ops = await queryUnfinishedMediaOps(workContext);
              for (const op of ops) {
                const isProtectedEdit =
                  op.kind === 'quick_edit' &&
                  op.settings?.edit !== undefined &&
                  NON_CANCELLABLE_QUICK_EDITS.has(op.settings.edit);
                if (!isProtectedEdit || trackedEdits.has(op.id)) {
                  continue;
                }
                trackedEdits.add(op.id);
                if (op.status === 'queued' && !op.claimed && !op.remotePending) {
                  try {
                    await cancelMediaOperation(
                      { id: op.id },
                      {
                        headers: asBearerAuth(await issueOwnerToken(workContext, op.ownerId)),
                        signal: workContext.signal,
                      },
                    );
                  } catch (error) {
                    const refusal = error as { status?: number; data?: { message?: string } };
                    const isExpectedRefusal =
                      refusal.status === 400 &&
                      refusal.data?.message === 'This edit finishes once it has started and cannot be cancelled';
                    if (!isExpectedRefusal) {
                      throw error;
                    }
                    const current = await queryUnfinishedMediaOps(workContext, op.id);
                    if (current.some((row) => row.status === 'queued' && !row.claimed && !row.remotePending)) {
                      throw error;
                    }
                  }
                }
              }
              return ops.some((op) => trackedEdits.has(op.id));
            },
            (unfinished) => !unfinished,
            100,
          );

          await resetWhilePaused({
            pause: async () => {
              controlPhase = 'pause queues';
              const snapshot = await waitUntil(
                workContext,
                async () => {
                  await execQuery(workContext, 'BEGIN');
                  try {
                    const lock = await execQuery(
                      workContext,
                      'SELECT pg_try_advisory_xact_lock_shared(100) AS acquired',
                    );
                    if (lock?.rows?.[0]?.acquired === false) {
                      await resetDb.query('ROLLBACK');
                      return;
                    }
                    const { rows } = await execQuery(
                      workContext,
                      'SELECT name, paused FROM job_queue ORDER BY name FOR UPDATE',
                    );
                    await execQuery(workContext, 'UPDATE job_queue SET paused = true');
                    await execQuery(workContext, 'COMMIT');
                    return rows as QueuePauseSnapshot;
                  } catch (error) {
                    try {
                      await resetDb.query('ROLLBACK');
                    } catch (error_) {
                      throw new AggregateError([error, error_], 'Pausing queues and its rollback failed', {
                        cause: error_,
                      });
                    }
                    throw error;
                  }
                },
                (value) => value !== undefined,
                100,
              );
              if (!snapshot) {
                throw new Error('Queue pause snapshot unavailable');
              }
              return snapshot;
            },
            drain: quiesceQueues,
            mutate: async () => {
              if (resetConfig) {
                controlPhase = 'reset fixture configuration';
                workContext.remaining();
                await utils.resetAdminConfig(adminToken!, workContext.signal);
                await quiesceQueues();
              }
              controlPhase = 'confirm stop before mutation';
              workContext.remaining();
              await assertResetExecutionsStopped((sql) => execQuery(workContext, sql));
              controlPhase = 'mutate fixtures';
              await mutate?.(resetDb, workContext);
            },
            restore: (snapshot) =>
              withDeadline('Restoring queue pause settings', cleanupBudget(), async (cleanupCtx) => {
                cleanupPhase = 'restore queue settings';
                await execQuery(cleanupCtx, 'BEGIN');
                try {
                  if (tempAdminId) {
                    await execQuery(cleanupCtx, 'DELETE FROM "user" WHERE id = $1', [tempAdminId]);
                    await execQuery(cleanupCtx, 'DELETE FROM user_audit WHERE "userId" = $1', [tempAdminId]);
                    await execQuery(cleanupCtx, 'DELETE FROM cluster_group WHERE id = $1', [tempAdminId]);
                  }
                  await execQuery(
                    cleanupCtx,
                    `UPDATE job_queue q SET paused = COALESCE((
                      SELECT original.paused
                      FROM jsonb_to_recordset($1::jsonb) AS original(name text, paused boolean)
                      WHERE original.name = q.name
                    ), false)`,
                    [JSON.stringify(snapshot)],
                  );
                  await execQuery(cleanupCtx, 'COMMIT');
                } catch (error) {
                  try {
                    await resetDb.query('ROLLBACK');
                  } catch (error_) {
                    throw new AggregateError([error, error_], 'Restoring queue settings and its rollback failed', {
                      cause: error_,
                    });
                  }
                  throw error;
                }
              }),
          });
        } catch (error) {
          hadFailure = true;
          primaryErr = error;
        }

        try {
          if (sessions.size > 0) {
            cleanupPhase = 'remove reset sessions';
            const hashedTokens = sessions
              .values()
              .map((entry) => entry.hashed)
              .toArray();
            await withDeadline('Removing reset session', cleanupBudget(), (cleanupCtx) =>
              execQuery(cleanupCtx, 'DELETE FROM "session" WHERE token = ANY($1::bytea[])', [hashedTokens]),
            );
          }
        } catch (error) {
          primaryErr = hadFailure
            ? new AggregateError([primaryErr, error], 'Reset and temporary session cleanup failed', {
                cause: error,
              })
            : error;
          hadFailure = true;
        } finally {
          try {
            cleanupPhase = 'close reset connection';
            await resetDb.end();
          } catch (error) {
            primaryErr = hadFailure
              ? new AggregateError([primaryErr, error], 'Reset and owned connection cleanup failed', {
                  cause: error,
                })
              : error;
            hadFailure = true;
          }
        }

        if (hadFailure) {
          throw primaryErr;
        }
      },
      signal,
    );
  } catch (error) {
    const busyQueueSummary = lastBusyQueues === undefined ? 'unknown' : lastBusyQueues.join(',') || 'none';
    priorResetError = new Error(
      `Reset failed: lastControlPhase=${controlPhase}; lastCleanupPhase=${cleanupPhase}; elapsedMs=${Math.round(performance.now() - startedAt)}; lastUnfinished=${lastUnfinishedFlag ?? 'unknown'}; lastUnfinishedQueues=${busyQueueSummary}`,
      { cause: error },
    );
    throw priorResetError;
  } finally {
    resetInFlight = false;
  }
};

export const utils = {
  connectDatabase,
  disconnectDatabase,
  drainQueues,

  resetDatabase: async (tables?: string[], signal?: AbortSignal) => {
    const isPartialReset = tables !== undefined;
    const targetTables = tables ?? DEFAULT_RESET_TABLES;
    if (targetTables.some((tableName) => !TABLE_NAME_PATTERN.test(tableName))) {
      throw new Error('Invalid reset table name');
    }

    const includesMetadata = targetTables.includes('system_metadata');
    const regularTables = targetTables.filter((tableName) => tableName !== 'system_metadata');

    await utils.drainQueues(
      (db, ctx) =>
        retryResetTransaction(ctx, async () => {
          const lockTimeoutMs = Math.min(20_000, ctx.remaining());
          await db.query('BEGIN');
          try {
            const lockQuery = resetLockSettings(lockTimeoutMs);
            await db.query(lockQuery.text, lockQuery.values);
            if (includesMetadata) {
              await db.query('DELETE FROM system_metadata WHERE key = ANY($1::text[])', [RESETTABLE_METADATA_KEYS]);
            }
            if (isPartialReset) {
              for (const tableName of regularTables) {
                ctx.remaining();
                await db.query(`DELETE FROM "${tableName}"`);
              }
            } else if (regularTables.length > 0) {
              ctx.remaining();
              const quotedList = regularTables.map((tableName) => `"${tableName}"`).join(', ');
              await db.query(`TRUNCATE ${quotedList} CASCADE`);
            }
            ctx.remaining();
            await db.query('COMMIT');
          } catch (error) {
            try {
              await db.query('ROLLBACK');
            } catch (error_) {
              throw new AggregateError([error, error_], 'Fixture reset and rollback failed', {
                cause: error_,
              });
            }
            throw error;
          }
        }),
      signal,
      includesMetadata,
    );
  },

  unzip: async (input: string, output: string) => {
    await runExec(`unzip -o -d "${output}" "${input}"`);
  },

  sha1: (bytes: Buffer) => createHash('sha1').update(bytes).digest('base64'),

  sha256: (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64'),

  connectWebsocket: async (accessToken: string, signal?: AbortSignal) => {
    let createdSocket: Socket | undefined;
    try {
      return await ownedWait(
        'Websocket connection',
        10_000,
        async (ctx) => {
          const socket = io(baseUrl, {
            path: '/api/socket.io',
            transports: ['websocket'],
            extraHeaders: asBearerAuth(accessToken),
            autoConnect: false,
            reconnection: false,
            forceNew: true,
            timeout: ctx.remaining(),
          });
          createdSocket = socket;

          return new Promise<Socket>((resolveSocket, rejectSocket) => {
            const detachWaitListeners = () => {
              ctx.signal.removeEventListener('abort', handleAbort);
              socket.off('connect', handleConnect).off('connect_error', handleError);
            };
            const handleError = (err: Error) => {
              detachWaitListeners();
              socket.removeAllListeners();
              socket.disconnect();
              rejectSocket(err);
            };
            const handleAbort = () => handleError(ctx.signal.reason);
            const handleConnect = () => {
              if (ctx.signal.aborted) {
                handleAbort();
                return;
              }
              detachWaitListeners();
              resolveSocket(socket);
            };

            ctx.signal.addEventListener('abort', handleAbort, { once: true });
            socket
              .once('connect', handleConnect)
              .once('connect_error', handleError)
              .on('on_upload_success', (payload: AssetResponseDto) => recordSocketEvent('assetUpload', payload.id))
              .on('on_asset_update', (payload: AssetResponseDto) => recordSocketEvent('assetUpdate', payload.id))
              .on('AssetHdrReadyV1', (assetId: string) => recordSocketEvent('assetHdrReady', assetId))
              .on('on_asset_hidden', (assetId: string) => recordSocketEvent('assetHidden', assetId))
              .on('on_asset_delete', (assetId: string) => recordSocketEvent('assetDelete', assetId))
              .on('on_user_delete', (userId: string) => recordSocketEvent('userDelete', userId));

            if (ctx.signal.aborted) {
              handleAbort();
            } else {
              socket.connect();
            }
          });
        },
        signal,
      );
    } catch (error) {
      createdSocket?.removeAllListeners();
      createdSocket?.disconnect();
      throw error;
    }
  },

  disconnectWebsocket: (ws: Socket) => {
    ws?.removeAllListeners();
    ws?.disconnect();
    eventJournal.clear();
  },

  resetEvents: () => {
    eventJournal.clear();
  },

  waitForWebsocketEvent: ({ event, id, total, timeout = 10_000, signal }: EventWaitOptions): Promise<void> =>
    ownedWait(
      `Waiting for ${event} event`,
      timeout,
      (ctx) => eventJournal.wait({ event, id, total, signal: ctx.signal }),
      signal,
    ),

  settlePendingWaits,
  waitForQueue,

  initSdk: () => {
    setBaseUrl(app);
  },

  adminSetup: async (options?: AdminInitOptions) => {
    const resolvedOptions = options ?? { onboarding: true };
    await signUpAdmin({ signUpDto: signupDto.admin });
    const session = await login({ loginCredentialDto: loginDto.admin });
    if (resolvedOptions.onboarding) {
      await updateAdminOnboarding(
        { adminOnboardingUpdateDto: { isOnboarded: true } },
        { headers: asBearerAuth(session.accessToken) },
      );
    }
    return session;
  },

  userSetup: async (accessToken: string, dto: UserAdminCreateDto) => {
    await createUserAdmin(
      { userAdminCreateDto: { shouldChangePassword: false, ...dto } },
      { headers: asBearerAuth(accessToken) },
    );
    return login({
      loginCredentialDto: { email: dto.email ?? dto.username ?? '', password: dto.password },
    });
  },

  createApiKey: (accessToken: string, permissions: Permission[]) =>
    createApiKey({ apiKeyCreateDto: { name: 'e2e', permissions } }, { headers: asBearerAuth(accessToken) }),

  createAlbum: (accessToken: string, dto: CreateAlbumDto) =>
    createAlbum({ createAlbumDto: dto }, { headers: asBearerAuth(accessToken) }),

  updateAlbumUser: (accessToken: string, args: Parameters<typeof updateAlbumUser>[0]) =>
    updateAlbumUser(args, { headers: asBearerAuth(accessToken) }),

  createAsset: async (
    accessToken: string,
    dto?: Partial<Omit<AssetMediaCreateDto, 'assetData' | 'sidecarData'>> & {
      assetData?: UploadPayload;
      sidecarData?: UploadPayload;
    },
    options: { signal?: AbortSignal; timeout?: number } = {},
  ) => {
    const timestamp = new Date().toISOString();
    const formFields = {
      fileCreatedAt: timestamp,
      fileModifiedAt: timestamp,
      ...dto,
    };

    const fileBytes = dto?.assetData?.bytes || makeRandomImage(32, 32);
    const fileName = dto?.assetData?.filename || 'example.png';

    if (dto?.assetData?.bytes) {
      console.log(`Uploading ${fileName}`);
    }

    const req = request(app)
      .post('/assets')
      .attach('assetData', fileBytes, fileName)
      .set('Authorization', `Bearer ${accessToken}`);

    if (dto?.sidecarData?.bytes) {
      void req.attach('sidecarData', dto.sidecarData.bytes, dto.sidecarData.filename);
    }

    for (const [fieldKey, fieldValue] of Object.entries(formFields)) {
      void req.field(fieldKey, String(fieldValue));
    }

    const { body, status } = await ownedWait(
      'Uploading test asset',
      options.timeout ?? defaultQueueBudgetMs(),
      (ctx) => requestOnce<request.Response>(ctx, () => req),
      options.signal,
    );

    const validCreated = status === 201 && body.status === AssetMediaStatus.Created;
    const validDuplicate = status === 200 && body.status === AssetMediaStatus.Duplicate;
    if (!validCreated && !validDuplicate) {
      throw new Error(`Asset upload failed: HTTP ${status}, status ${String(body.status)}`);
    }
    if (typeof body.id !== 'string' || !UUID_PATTERN.test(body.id)) {
      throw new Error('Asset upload did not return a valid asset id');
    }
    return body as AssetMediaResponseDto;
  },

  createImageFile: (filePath: string) => {
    const parentDir = dirname(filePath);
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }
    writeFileSync(filePath, makeRandomImage());
  },

  createDirectory: (dirPath: string) => {
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true });
    }
  },

  removeImageFile: (filePath: string) => {
    if (existsSync(filePath)) {
      rmSync(filePath);
    }
  },

  renameImageFile: (oldPath: string, newPath: string) => {
    if (existsSync(oldPath)) {
      renameSync(oldPath, newPath);
    }
  },

  removeDirectory: (dirPath: string) => {
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true });
    }
  },

  getSystemConfig: (accessToken: string) => getConfig({ headers: asBearerAuth(accessToken) }),

  getAssetInfo: (accessToken: string, id: string) => getAssetInfo({ id }, { headers: asBearerAuth(accessToken) }),

  searchAssets: async (accessToken: string, dto: MetadataSearchDto) =>
    searchAssets({ metadataSearchDto: dto }, { headers: asBearerAuth(accessToken) }),

  archiveAssets: (accessToken: string, ids: string[]) =>
    updateAssets(
      { assetBulkUpdateDto: { ids, visibility: AssetVisibility.Archive } },
      { headers: asBearerAuth(accessToken) },
    ),

  deleteAssets: (accessToken: string, ids: string[]) =>
    deleteAssets({ assetBulkDeleteDto: { ids } }, { headers: asBearerAuth(accessToken) }),

  createPerson: async (accessToken: string, dto?: PersonCreateDto) => {
    const created = await createPerson({ personCreateDto: dto ?? {} }, { headers: asBearerAuth(accessToken) });
    await utils.setPersonThumbnail(created.id);
    return created;
  },

  setAssetLock: async (assetId: string, reason: 'marked' | 'detected' | 'frameleaf-locked-folder') => {
    const db = await utils.connectDatabase();
    const priorVisibility = reason === 'frameleaf-locked-folder' ? 'locked' : null;
    await db.query(
      `INSERT INTO asset_lock ("assetId", reason, "previousVisibility")
       VALUES ($1, $2, $3)
       ON CONFLICT ("assetId") DO UPDATE
         SET reason = excluded.reason,
             "previousVisibility" = excluded."previousVisibility"`,
      [assetId, reason, priorVisibility],
    );
  },

  seedStudioExport: async ({
    ownerId,
    projectId,
    resultAssetId,
    sourceAssetIds,
    version,
  }: {
    ownerId: string;
    projectId: string;
    resultAssetId: string;
    sourceAssetIds: string[];
    version: number;
  }) => {
    const db = await utils.connectDatabase();
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO studio_export_version
         ("ownerId", "projectId", revision, "revisionDigest", state, version, scope, destination, settings,
          "resultAssetId", privacy, "publishedAt")
       VALUES ($1, $2, 1, 'e2e', 'published', $5, 'library', 'local', '{}'::jsonb, $3,
          jsonb_build_object('lockReason', null, 'sourceCount', $4::int), now())
       RETURNING id`,
      [ownerId, projectId, resultAssetId, sourceAssetIds.length, version],
    );
    const versionId = rows[0].id;
    for (const sourceId of sourceAssetIds) {
      await db.query(
        `INSERT INTO studio_export_version_source
           ("versionId", key, kind, "resourceId", "assetId", "ownerId", "sourceAccess", locked)
         VALUES ($1, $2, 'library-asset', $3::text, $3::uuid, $4, 'owner', false)`,
        [versionId, `library-asset:${sourceId}`, sourceId, ownerId],
      );
    }
    return versionId;
  },

  createFace: async ({
    assetId,
    personGroupId,
    imageWidth = 32,
    imageHeight = 32,
  }: {
    assetId: string;
    personGroupId: string;
    imageWidth?: number;
    imageHeight?: number;
  }) => {
    const db = await utils.connectDatabase();
    await db.query(
      `INSERT INTO asset_face
         ("assetId", "personGroupId", "imageWidth", "imageHeight",
          "boundingBoxX1", "boundingBoxY1", "boundingBoxX2", "boundingBoxY2")
       VALUES ($1, $2, $3, $4, 0, 0, $3, $4)`,
      [assetId, personGroupId, imageWidth, imageHeight],
    );
  },

  createFeaturedFaceWithEmbedding: async ({
    assetId,
    personGroupId,
    seed,
  }: {
    assetId: string;
    personGroupId: string;
    seed: number;
  }) => {
    const db = await utils.connectDatabase();
    const vector = Array.from({ length: 512 }, (_, idx) => (idx === seed % 512 ? 1 : 0.001));
    const { rows } = await db.query<{ id: string }>(
      'INSERT INTO asset_face ("assetId", "personGroupId") VALUES ($1, $2) RETURNING id',
      [assetId, personGroupId],
    );
    const faceId = rows[0].id;
    await db.query('INSERT INTO face_search ("faceId", embedding) VALUES ($1, $2)', [faceId, `[${vector.join(',')}]`]);
    await db.query('UPDATE "person" SET "faceAssetId" = $1 WHERE "personGroupId" = $2', [faceId, personGroupId]);
    return faceId;
  },

  createDetectedFace: async ({
    assetId,
    personGroupId,
    imageWidth,
    imageHeight,
    box,
  }: {
    assetId: string;
    personGroupId: string | null;
    imageWidth: number;
    imageHeight: number;
    box: { x1: number; y1: number; x2: number; y2: number };
  }) => {
    const db = await utils.connectDatabase();
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO asset_face
         ("assetId", "personGroupId", "imageWidth", "imageHeight",
          "boundingBoxX1", "boundingBoxY1", "boundingBoxX2", "boundingBoxY2", "sourceType")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'machine-learning')
       RETURNING id`,
      [assetId, personGroupId, imageWidth, imageHeight, box.x1, box.y1, box.x2, box.y2],
    );
    return rows[0].id;
  },

  setPersonThumbnail: async (personId: string) => {
    const db = await utils.connectDatabase();
    await db.query(`UPDATE "person" set "thumbnailPath" = '/my/awesome/thumbnail.jpg' where "personGroupId" = $1`, [
      personId,
    ]);
  },

  createSharedLink: (accessToken: string, dto: SharedLinkCreateDto) =>
    createSharedLink({ sharedLinkCreateDto: dto }, { headers: asBearerAuth(accessToken) }),

  createLibrary: (accessToken: string, dto: CreateLibraryDto) =>
    createLibrary({ createLibraryDto: dto }, { headers: asBearerAuth(accessToken) }),

  validateLibrary: (accessToken: string, id: string, dto: ValidateLibraryDto) =>
    validate({ id, validateLibraryDto: dto }, { headers: asBearerAuth(accessToken) }),

  updateLibrary: (accessToken: string, id: string, dto: UpdateLibraryDto) =>
    updateLibrary({ id, updateLibraryDto: dto }, { headers: asBearerAuth(accessToken) }),

  createPartner: (accessToken: string, id: string) =>
    createPartner({ partnerCreateDto: { sharedWithId: id } }, { headers: asBearerAuth(accessToken) }),

  waitForPartnerCopy: async (recipientId: string, sourceAssetId: string, ms = process.env.CI ? 60_000 : 20_000) => {
    const db = await utils.connectDatabase();
    const deadlineMs = Date.now() + ms;
    let recordedJobs: { name: string; state: string }[] = [];

    while (Date.now() < deadlineMs) {
      const { rows } = await db.query<{ id: string | null; jobs: typeof recordedJobs }>(
        `SELECT copy.id,
           coalesce((
             SELECT jsonb_agg(jsonb_build_object('name', job.name, 'state', job.state))
             FROM public.job job
             WHERE job."dedupKey" IN (
               'partner-copy/' || source.id::text || '/' || $2::text,
               'partner-backfill/' || source."ownerId"::text || '/' || $2::text
             )
           ), '[]'::jsonb) AS jobs
         FROM public.asset source
         LEFT JOIN public.asset_origin origin
           ON origin."sourceAssetId" = source.id AND origin."ownerId" = $2::uuid
         LEFT JOIN public.asset copy
           ON copy.id = origin."assetId" AND copy."ownerId" = $2::uuid AND copy."deletedAt" IS NULL
         WHERE source.id = $1`,
        [sourceAssetId, recipientId],
      );

      const entry = rows[0];
      recordedJobs = entry?.jobs ?? [];
      const failedJobs = recordedJobs.filter((job) => FAILED_PARTNER_JOB_STATES.has(job.state));
      if (failedJobs.length > 0) {
        throw new Error(`Partner copy of ${sourceAssetId} did not complete: ${JSON.stringify(failedJobs)}`);
      }
      if (entry?.id && recordedJobs.length > 0 && recordedJobs.every((job) => job.state === 'completed')) {
        return entry.id;
      }
      await delay(200);
    }

    throw new Error(
      `Timed out waiting for ${recipientId}'s copy of ${sourceAssetId}; SQL jobs: ${JSON.stringify(recordedJobs)}`,
    );
  },

  updateMyPreferences: (accessToken: string, userPreferencesUpdateDto: UserPreferencesUpdateDto) =>
    updateMyPreferences({ userPreferencesUpdateDto }, { headers: asBearerAuth(accessToken) }),

  createStack: (accessToken: string, assetIds: string[]) =>
    createStack({ stackCreateDto: { assetIds } }, { headers: asBearerAuth(accessToken) }),

  setAssetDuplicateId: (accessToken: string, assetId: string, duplicateId: string | null) =>
    updateAssets({ assetBulkUpdateDto: { ids: [assetId], duplicateId } }, { headers: asBearerAuth(accessToken) }),

  upsertTags: (accessToken: string, tags: string[]) =>
    upsertTags({ tagUpsertDto: { tags } }, { headers: asBearerAuth(accessToken) }),

  tagAssets: (accessToken: string, tagId: string, assetIds: string[]) =>
    tagAssets({ id: tagId, bulkIdsDto: { ids: assetIds } }, { headers: asBearerAuth(accessToken) }),

  createJob: async (accessToken: string, jobCreateDto: JobCreateDto) =>
    ownedWait('Create job', defaultQueueBudgetMs(), async (ctx) => {
      ctx.remaining();
      return createJob({ jobCreateDto }, { headers: asBearerAuth(accessToken), signal: ctx.signal });
    }),

  queueCommand: async (accessToken: string, name: QueueName, queueCommandDto: QueueCommandDto) =>
    runQueueCommandLegacy({ name, queueCommandDto }, { headers: asBearerAuth(accessToken) }),

  /** The same for an account that signs in through the form instead of `setAuthCookies`. */
  useClassicLook: (adminAccessToken: string, userId: string) =>
    updateUserPreferencesAdmin(
      { id: userId, userPreferencesUpdateDto: { look: { design: LookDesign.Classic } } },
      { headers: asBearerAuth(adminAccessToken) },
    ),

  setAuthCookies: async (context: BrowserContext, accessToken: string, domain = playwrightHost) => {
    // FL-2499: the browser tests describe the classic look (see `classicLook` in playwright.config.ts).
    await utils.updateMyPreferences(accessToken, { look: { design: LookDesign.Classic } });
    const baseCookie = { domain, path: '/', expires: COOKIE_EXPIRY_UNIX, secure: false, sameSite: 'Lax' as const };
    await context.addCookies([
      { ...baseCookie, name: 'frameleaf_access_token', value: accessToken, httpOnly: true },
      { ...baseCookie, name: 'frameleaf_auth_type', value: 'password', httpOnly: true },
      { ...baseCookie, name: 'frameleaf_is_authenticated', value: 'true', httpOnly: false },
    ]);
  },

  mockMapStyle: async (context: BrowserContext, failWith?: 404 | 500) => {
    await context.route(/\/v1\/style\/(light|dark)\.json(\?.*)?$/, (route) => {
      if (failWith) {
        return route.fulfill({ status: failWith, contentType: 'text/plain', body: 'map style unavailable' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          version: 8,
          sources: {},
          layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e8ecef' } }],
        }),
      });
    });
  },

  mockTileHost: async (context: BrowserContext) => {
    await context.route(/^https:\/\/tiles\.frameleaf\.cloud\//, buildTileHostHandler);
  },

  setMaintenanceAuthCookie: async (context: BrowserContext, token: string, domain = '127.0.0.1') => {
    await context.addCookies([
      {
        name: 'frameleaf_maintenance_token',
        value: token,
        domain,
        path: '/',
        expires: COOKIE_EXPIRY_UNIX,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      },
    ]);
  },

  enterMaintenance: async (accessToken: string) => {
    let cookieHeaders: string[] | undefined;
    await setMaintenanceMode(
      { setMaintenanceModeDto: { action: MaintenanceAction.Start } },
      {
        headers: asBearerAuth(accessToken),
        fetch: (...args: Parameters<typeof fetch>) =>
          // eslint-disable-next-line unicorn/prefer-await
          fetch(...args).then((res) => {
            cookieHeaders = res.headers.getSetCookie();
            return res;
          }),
      },
    );
    return cookieHeaders;
  },

  endMaintenance: async (context: BrowserContext, fallbackToken?: string) => {
    const storedCookies = await context.cookies();
    const token = storedCookies.find((cookie) => cookie.name === 'frameleaf_maintenance_token')?.value ?? fallbackToken;
    const requestHeaders = {
      cookie: `frameleaf_maintenance_token=${token}`,
      'content-type': 'application/json',
    };

    const deadlineMs = Date.now() + 25_000;
    while (await probeMaintenanceState()) {
      if (!token || Date.now() > deadlineMs) {
        throw new Error(`The server did not leave maintenance mode${token ? '' : ': no maintenance token'}`);
      }
      try {
        const res = await fetch(`${app}/admin/maintenance/status`, { headers: requestHeaders });
        const statusPayload = res.ok ? await res.json() : null;
        const restoreActive = statusPayload?.action === MaintenanceAction.RestoreDatabase && !statusPayload.error;
        if (statusPayload && statusPayload.action !== MaintenanceAction.End && !restoreActive) {
          await fetch(`${app}/admin/maintenance`, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify({ action: MaintenanceAction.End }),
          });
        }
      } catch {
        // Server is restarting; retry on the next poll interval.
      }
      await delay(1000);
    }
  },

  resetTempFolder: () => {
    const folder = `${testAssetDir}/temp`;
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
  },

  putFile(source: string, dest: string) {
    return executeCommand('docker', ['cp', source, `${SERVER_CONTAINER}:${dest}`]).promise;
  },

  async putTextFile(contents: string, dest: string) {
    const scratchDir = await mkdtemp(join(tmpdir(), 'test-'));
    const tempFile = join(scratchDir, 'file');
    await pipeline(Readable.from(contents), createWriteStream(tempFile));
    return executeCommand('docker', ['cp', tempFile, `${SERVER_CONTAINER}:${dest}`]).promise;
  },

  async move(source: string, dest: string) {
    return runServerContainerCmd(['mv', source, dest]);
  },

  async copyFolder(source: string, dest: string) {
    return runServerContainerCmd(['cp', '-r', source, dest]);
  },

  async deleteFile(path: string) {
    return runServerContainerCmd(['rm', path]);
  },

  async deleteFolder(path: string) {
    return runServerContainerCmd(['rm', '-r', path]);
  },

  async truncateFolder(path: string) {
    return runServerContainerCmd(['find', path, '-type', 'f', '-exec', 'truncate', '-s', '1', '{}', ';']);
  },

  async mkFolder(path: string) {
    return runServerContainerCmd(['mkdir', '-p', path]);
  },

  createBackup: async (accessToken: string) => {
    await utils.createJob(accessToken, { name: ManualJobName.BackupDatabase });
    await utils.waitForQueueFinish(accessToken, 'backupDatabase');
    return utils.poll(
      () => request(app).get('/admin/database-backups').set('Authorization', `Bearer ${accessToken}`),
      ({ status, body }) => status === 200 && body.backups.length === 1,
      ({ body }) => body.backups[0].filename,
    );
  },

  resetBackups: async (accessToken: string) => {
    const { backups } = await listDatabaseBackups({ headers: asBearerAuth(accessToken) });
    await deleteDatabaseBackup(
      { databaseBackupDeleteDto: { backups: backups.map((item) => item.filename) } },
      { headers: asBearerAuth(accessToken) },
    );
  },

  prepareTestBackup: async (generate: 'empty' | 'corrupted', accessToken: string) => {
    const backupName = await utils.createBackup(accessToken);
    const workDir = await mkdtemp(join(tmpdir(), 'test-'));
    const originalPath = join(workDir, 'source.sql.gz');
    const modifiedPath = join(workDir, 'fixture.sql.gz');

    try {
      const pullResult = await executeCommand('docker', [
        'cp',
        `${SERVER_CONTAINER}:/data/backups/${backupName}`,
        originalPath,
      ]).promise;
      if (pullResult.exitCode !== 0) {
        throw new Error(`Could not copy the canonical backup fixture: ${pullResult.stderr}`);
      }

      const rawBytes = await readFile(originalPath);
      await writeFile(modifiedPath, amendBackupFixture(rawBytes, generate));

      const pushResult = await executeCommand('docker', [
        'cp',
        modifiedPath,
        `${SERVER_CONTAINER}:/data/backups/${backupName}`,
      ]).promise;
      if (pushResult.exitCode !== 0) {
        throw new Error(`Could not install the canonical backup fixture: ${pushResult.stderr}`);
      }

      return backupName;
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  },

  resetAdminConfig: async (accessToken: string, signal?: AbortSignal) => {
    const reqOptions = { headers: asBearerAuth(accessToken), signal };
    const defaultCfg = await getConfigDefaults(reqOptions);
    await updateConfig({ adminConfigDto: defaultCfg }, reqOptions);

    const credentials = await getConfigCredentials(reqOptions);
    for (const cred of credentials) {
      if (cred.configured) {
        await deleteConfigCredential({ name: cred.name }, reqOptions);
      }
    }

    const remoteDefaults = defaultCfg.frameleafCloud?.remoteAccess;
    if (!remoteDefaults) {
      return;
    }

    const currentRemote = await getRemoteAccess(reqOptions);
    if (currentRemote.customHostname) {
      await removeRemoteHostname(reqOptions);
    }

    const targetRemote = {
      enabled: remoteDefaults.enabled,
      mode: remoteDefaults.mode,
      directPort: remoteDefaults.directPort,
      portMapping: remoteDefaults.portMapping,
      publicUrl: remoteDefaults.publicUrl,
    };

    const remoteDiffers =
      currentRemote.enabled !== targetRemote.enabled ||
      currentRemote.mode !== targetRemote.mode ||
      currentRemote.directPort !== targetRemote.directPort ||
      currentRemote.portMapping !== targetRemote.portMapping ||
      currentRemote.publicUrlChoice !== targetRemote.publicUrl;

    if (remoteDiffers) {
      await updateRemoteAccess({ remoteAccessUpdateDto: targetRemote }, reqOptions);
    }
  },

  isQueueEmpty: (accessToken: string, queue: keyof QueuesResponseLegacyDto, signal?: AbortSignal) =>
    ownedWait(
      `Reading queue ${queue}`,
      defaultQueueBudgetMs(),
      async (ctx) => {
        const info = await fetchQueueState(accessToken, queue as QueueName, ctx);
        if (info.statistics.failed > 0) {
          throw new Error(`Queue ${queue} has failed or blocked jobs; it did not complete successfully`);
        }
        return !info.hasUnfinishedWork;
      },
      signal,
    ),

  waitForAllQueuesFinish: (accessToken: string, signal?: AbortSignal) =>
    ownedWait(
      'Waiting for all queues',
      defaultQueueBudgetMs(),
      (ctx) =>
        waitUntil(
          ctx,
          async () => {
            let hasBusyQueue = false;
            for (const queueName of Object.values(QueueName)) {
              const info = await fetchQueueState(accessToken, queueName, ctx);
              if (info.statistics.failed > 0) {
                throw new Error(`Queue ${queueName} has failed or blocked jobs; it did not complete successfully`);
              }
              hasBusyQueue ||= info.hasUnfinishedWork;
            }
            return hasBusyQueue;
          },
          (busy) => !busy,
        ),
      signal,
    ),

  waitForQueueFinish: (accessToken: string, queue: keyof QueuesResponseLegacyDto, ms?: number, signal?: AbortSignal) =>
    ownedWait(
      `Waiting for queue ${queue}`,
      ms ?? defaultQueueBudgetMs(),
      (ctx) => waitForQueue(accessToken, queue as QueueName, ctx),
      signal,
    ),

  waitForQueueIdle: (accessToken: string, queue: keyof QueuesResponseLegacyDto, signal?: AbortSignal) =>
    ownedWait(
      `Waiting for queue ${queue} to stop executing`,
      defaultQueueBudgetMs(),
      (ctx) =>
        waitUntil(
          ctx,
          (current) => fetchQueueState(accessToken, queue as QueueName, current),
          ({ statistics }) => statistics.active === 0 && statistics.waiting === 0,
        ),
      signal,
    ),

  cliLogin: async (accessToken: string) => {
    const { secret } = await utils.createApiKey(accessToken, [Permission.All]);
    await immichCli(['login', app, secret]);
    return secret;
  },

  scan: (accessToken: string, id: string, signal?: AbortSignal) =>
    ownedWait(
      `Scanning library ${id}`,
      defaultQueueBudgetMs(),
      async (ctx) => {
        await scanLibrary({ id }, { headers: asBearerAuth(accessToken), signal: ctx.signal });
        for (const queueName of SCAN_WAIT_QUEUES) {
          await waitForQueue(accessToken, queueName, ctx);
        }
      },
      signal,
    ),

  waitForAssetReady: async (
    accessToken: string,
    id: string,
    options: {
      video?: boolean;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      timeout?: number;
    } = {},
  ) => {
    const startedAt = performance.now();
    let step = 'start';
    try {
      return await ownedWait(
        `Waiting for asset ${id}`,
        options.timeout ?? defaultQueueBudgetMs(),
        async (ctx) => {
          const requiredQueues = options.video
            ? [...ASSET_READY_BASE_QUEUES, QueueName.VideoConversion]
            : ASSET_READY_BASE_QUEUES;

          for (const queueName of requiredQueues) {
            step = `queue ${queueName}`;
            await waitForQueue(accessToken, queueName, ctx);
          }

          const reqHeaders = options.headers ?? asBearerAuth(accessToken);
          step = 'asset info';
          const assetInfo = await getAssetInfo({ id }, { headers: reqHeaders, signal: ctx.signal });
          ctx.remaining();
          if (assetInfo.id !== id) {
            throw new Error('Asset readiness returned another asset');
          }

          step = 'preview';
          const previewBlob = await viewAsset(
            { id, size: AssetMediaSize.Preview },
            { headers: reqHeaders, signal: ctx.signal },
          );
          ctx.remaining();
          if (previewBlob.size === 0 || !previewBlob.type.startsWith('image/')) {
            throw new Error(`Asset ${id} did not publish a readable preview`);
          }
          return assetInfo;
        },
        options.signal,
      );
    } catch (error: unknown) {
      throw new Error(`Asset readiness failed: phase=${step}; elapsedMs=${Math.round(performance.now() - startedAt)}`, {
        cause: error,
      });
    }
  },

  poll: (
    cb: () => request.Test,
    validate: (value: request.Response) => boolean,
    map?: (value: request.Response) => any,
    signal?: AbortSignal,
  ) =>
    ownedWait(
      'Polling test endpoint',
      5000,
      async (ctx) => {
        const matched = await pollRequest<request.Response>(ctx, cb, (res) => {
          if (res.status >= 500) {
            throw new Error(`Polling test endpoint failed: HTTP ${res.status}`);
          }
          return validate(res);
        });
        return map ? map(matched) : matched;
      },
      signal,
    ),
};

// eslint-disable-next-line unicorn/no-top-level-side-effects
utils.initSdk();

if (!existsSync(`${testAssetDir}/albums`)) {
  throw new Error(`Test assets not found in ${testAssetDir}. Populate test fixtures before running E2E suites.`);
}
