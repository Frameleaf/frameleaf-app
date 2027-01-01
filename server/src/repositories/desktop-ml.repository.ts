import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { type Kysely, type QueryExecutorProvider, type Selectable, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import z from 'zod';
import { SystemMetadataKey } from 'src/enum.js';
import { createQueueClient } from 'src/queue/connection.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import {
  type DesktopWorkerGrant,
  type DesktopWorkerTables,
  desktopHouseholdDevices,
  desktopWorkerAccountAllowed,
  lockDesktopWorker,
  lockDesktopWorkerForAdoption,
} from 'src/repositories/desktop-worker.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';

export type { DesktopWorkerGrant } from 'src/repositories/desktop-worker.repository.js';
import { DesktopMlAttemptTable, DesktopMlTaskTable } from 'src/schema/tables/desktop-ml-task.table.js';
import { type DesktopQualificationTables } from 'src/schema/tables/desktop-worker-qualification.table.js';
import { type AssetSourceAuthority, assertAssetSource, readAssetSource } from 'src/utils/asset-source-authority.js';
import { chosenDesktop, readDesktopChoices } from 'src/utils/desktop-choice.js';
import {
  DESKTOP_CATEGORIES_METADATA_KEY,
  DESKTOP_V3_WORKLOAD_KEYS,
  DesktopCategorySwitchesSchema,
  isDesktopWorkloadCategoryEnabled,
  normalizeDesktopWorkloadKey,
  stripDesktopV3ConfigEnvelope,
} from 'src/utils/desktop-gpu-policy.js';
import { type DesktopMlDisclosure, desktopMlDisclosureSchema } from 'src/utils/desktop-ml-disclosure.js';
import { equivalentDesktopModelKeys } from 'src/utils/desktop-model-equivalents.js';
import {
  DESKTOP_CANCELS_BEFORE_FAILURE,
  DESKTOP_CANCELS_PER_TASK,
  DESKTOP_CANCEL_WINDOW_SECONDS,
  DESKTOP_LEASE_SECONDS,
  DESKTOP_PRESENCE_SECONDS,
  DESKTOP_REQUALIFY_HOLD_SECONDS,
} from 'src/utils/desktop-worker-timing.js';
import { lockedAssetIdExists } from 'src/utils/locked.js';
import { canonicalJson } from 'src/utils/object.js';

export type DesktopMlTables = {
  desktop_ml_task: DesktopMlTaskTable;
  desktop_ml_attempt: DesktopMlAttemptTable;
};
type DesktopMlDatabase = DB & DesktopMlTables & DesktopWorkerTables & DesktopQualificationTables;
type Task = Selectable<DesktopMlTaskTable>;

/** FL-1484: `OR d.id IN (…)` for the computers that work on everyone's photos; nothing when there are none. */
const householdMatch = (devices: readonly string[]) =>
  devices.length > 0 ? sql`OR d.id IN (${sql.join(devices.map((id) => sql`${id}::uuid`))})` : sql``;
/**
 * Which tasks a computer may be given and may read: its own account's, and (FL-1484 / FL-2433) another account's
 * on a computer that works on everyone's photos for any known photo (including Locked photos). It fails closed: a
 * task that does not say which photo it is from (`disclosure.source`) stays on its owner's own computers, as a
 * gallery guest's selfie does (FL-1058).
 */
const mayRun = (worker: { ownerId: string; household: boolean }) =>
  worker.household
    ? sql<boolean>`(desktop_ml_task."ownerId" = ${worker.ownerId}::uuid OR (
        desktop_ml_task.disclosure -> 'source' ->> 'assetId' IS NOT NULL
        AND desktop_ml_task.disclosure ->> 'workload' IS DISTINCT FROM 'guest-face'))`
    : sql<boolean>`desktop_ml_task."ownerId" = ${worker.ownerId}::uuid`;
/**
 * FL-2538: photo work given to one chosen computer is offered to no other. Work that only its owner's own computers
 * may read (a search, a gallery guest's selfie) names no photo and keeps going to those. `keys` are the model keys
 * chosen for another computer.
 */
const notForAnother = (keys: readonly string[]) =>
  keys.length === 0
    ? sql<boolean>`true`
    : sql<boolean>`NOT (desktop_ml_task."modelKey" = ANY(${keys}::text[])
        AND desktop_ml_task.disclosure -> 'source' ->> 'assetId' IS NOT NULL
        AND desktop_ml_task.disclosure ->> 'workload' IS DISTINCT FROM 'guest-face')`;
type Attempt = Selectable<DesktopMlAttemptTable>;
type TaskMetadata = Omit<Task, 'input'>;
const taskColumns = [
  'id',
  'ownerId',
  'modelKey',
  'authorityKey',
  'disclosure',
  'config',
  'configSha256',
  'inputSha256',
  'inputKind',
  'state',
  'generation',
  'attemptId',
  'result',
  'resultSha256',
  'createdAt',
  'deadlineAt',
] as const;
export type DesktopMlClaim = {
  task: Omit<Task, 'input'>;
  attempt: Attempt;
  /** Optional legacy qualification id; null when registered directly without qualification. */
  qualificationId: string | null;
  workerModelKey: string;
  qualificationExpiresAt: Date | null;
  /** The lease this desktop already held, returned again; not one made by this claim. */
  resumed: boolean;
  /** Optional inline base64 input payload when `inlineInputMaxBytes` was requested and satisfied. */
  inputBase64?: string;
};
export type DesktopMlClaimOptions = {
  slots?: number;
  maxTasks?: number;
  inlineInputMaxBytes?: number;
  protocolVersion?: number;
  authorizeInput?: (task: TaskMetadata, tx: Transaction<DB>) => Promise<void>;
};
export type DesktopFailureCode =
  'inference-failed' | 'input-invalid' | 'model-unavailable' | 'cancelled' | 'invalid-runtime-options';
export type DesktopMlRequest = Pick<Task, 'ownerId' | 'modelKey' | 'authorityKey' | 'config' | 'inputKind'> & {
  input: Buffer;
  deadlineAt: Date;
  disclosure?: DesktopMlDisclosure;
};
const jsonObject = z.record(z.string(), z.json());
const failuresSchema = z.record(
  z.string(),
  z.object({
    failures: z.number().int().min(0),
    at: z.iso.datetime(),
    heldUntil: z.iso.datetime().optional(),
    cancels: z.number().int().min(0).optional(),
    cancelsFrom: z.iso.datetime().optional(),
    cancelAt: z.iso.datetime().optional(),
    /** The newest lease of the model the desktop had when its last stop was counted (UTC, microseconds). */
    cancelLease: z.string().optional(),
    /** Set when that stop was counted as a hand-back: true past the cap, where it is already a failure. */
    stopFailed: z.boolean().optional(),
  }),
);
/**
 * Per desktop and model: failures in a row and when the last one was counted, a hold after the model was
 * withdrawn, and the hand-backs (`cancelled`) in the current window with when the last one was counted.
 */
export type DesktopModelFailures = z.infer<typeof failuresSchema>;
const failureKey = (deviceId: string, modelKey: string) => `${deviceId}:${modelKey}`;
/**
 * The most desktop tasks open at once. Each holds its input (a preview image, at most 16 MB) in the
 * database until a desktop returns it. It was 32 when a desktop held one lease; with several leases per
 * desktop that would cap a few desktops at a handful of tasks each.
 * ponytail: a fixed bound; scale it with the desktops' total capacity if 256 is ever the limit in practice.
 */
export const MAX_OPEN_TASKS = 256;
/** The most input bytes open desktop tasks hold in the database together. One task always fits. */
export const MAX_OPEN_TASK_BYTES = 512 * 1024 * 1024;
/** The most tasks one desktop is ever given at once, whatever it asks for. */
export const MAX_DESKTOP_LEASES = 64;
/** The kind of work a model key names: `clip`, `face`, `ocr` or `description`. */
const workloadOf = (modelKey: string) => modelKey.split(':', 1)[0];
/** The queue each kind of desktop work comes from. */
const WORKLOAD_QUEUES: Record<string, string> = {
  clip: 'smartSearch',
  face: 'faceDetection',
  ocr: 'ocr',
  description: 'imageDescription',
  'face-eye-score': 'faceDetection',
  'animal-detect': 'smartSearch',
  'animal-embed': 'smartSearch',
  'nsfw-detection': 'nsfwDetection',
  'video-moment-captions': 'videoUnderstanding',
  'speech-transcribe': 'library',
  'speech-translate': 'library',
  'voice-cleanup': 'library',
  'music-gen': 'library',
  inpaint: 'library',
  'object-removal': 'library',
  'scan-split': 'library',
  'subject-matte': 'library',
  'assistant-plan': 'library',
  'restoration-faithful': 'library',
  'restoration-creative': 'library',
  'photo-repair': 'library',
  colourise: 'library',
  interpolation: 'library',
  'generative-edit': 'library',
  'semantic-mask': 'library',
};
/**
 * Queue and per-asset job names corresponding to each desktop workload, used by v3 `pendingCounts`
 * so multi-wave desktops can see waiting or deferred jobs for waves they have not loaded yet.
 */
const WORKLOAD_JOB_SPECS: Record<string, { queue: string; names: readonly string[] }> = {
  clip: { queue: 'smartSearch', names: ['SmartSearch'] },
  face: { queue: 'faceDetection', names: ['AssetDetectFaces'] },
  'face-eye-score': { queue: 'faceDetection', names: ['FaceEyeScore'] },
  ocr: { queue: 'ocr', names: ['Ocr'] },
  description: { queue: 'imageDescription', names: ['ImageDescription'] },
  'nsfw-detection': { queue: 'nsfwDetection', names: ['NsfwDetection'] },
  'animal-detect': { queue: 'petRecognition', names: ['PetRecognition'] },
  'animal-embed': { queue: 'petRecognition', names: ['PetRecognition'] },
};
const UUID_TEXT_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const LEGACY_V1_V2_WORKLOADS = new Set(['clip', 'ocr', 'face', 'description']);
const ALLOWED_V3_WORKLOADS = new Set<string>(DESKTOP_V3_WORKLOAD_KEYS);
const V3_ONLY_WORKLOADS = new Set<string>(
  DESKTOP_V3_WORKLOAD_KEYS.filter((workload) => !LEGACY_V1_V2_WORKLOADS.has(workload)),
);
const hasV3TaskEnvelope = (config: unknown): boolean => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  return 'priority' in config || 'runtimeOptions' in config || 'inputGrant' in config;
};
/** The Jobs concurrency setting of each kind of work's queue; 1 where the queue has no row yet. */
// Either executor, named exactly: checking a Transaction against Kysely<DesktopMlDatabase> walks the whole
// schema type and passes TypeScript's limit (TS2590).
const queueLimits = async (
  db: Kysely<DesktopMlDatabase> | Transaction<DesktopMlDatabase>,
): Promise<Record<string, number>> => {
  const { rows } = await sql<{ name: string; concurrency: number }>`
    SELECT name, concurrency FROM job_queue WHERE name=ANY(${Object.values(WORKLOAD_QUEUES)}::text[])`.execute(db);
  return Object.fromEntries(
    Object.entries(WORKLOAD_QUEUES).map(([workload, queue]) => [
      workload,
      Math.max(1, rows.find((row) => row.name === queue)?.concurrency ?? 1),
    ]),
  );
};
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const leaseEnd = (deadline: Date, credentialExpiry: Date) =>
  sql<Date>`least(${deadline}, ${credentialExpiry}, clock_timestamp() + ${sql.raw(`interval '${DESKTOP_LEASE_SECONDS} seconds'`)})`;
const seenSince = sql.raw(`clock_timestamp() - interval '${DESKTOP_PRESENCE_SECONDS} seconds'`);
/** A task made for one key can be run under the same encoder's key of another desktop runtime revision. */
/** `pendingCounts` never reports more than this for one key. */
export const PENDING_COUNT_CAP = 1000;
const sameModel = (taskModelKey: string, held: string) => equivalentDesktopModelKeys(taskModelKey).includes(held);

/** Wakes between the server's processes: `work`, `work:<workload>` or `result:<task id>`. */
const DESKTOP_ML_CHANNEL = 'frameleaf_desktop_ml';

@Injectable()
export class DesktopMlRepository implements OnModuleDestroy {
  private db: Kysely<DesktopMlDatabase>;
  private readonly events = new EventEmitter();
  private listener?: ReturnType<typeof createQueueClient>;
  private listening?: Promise<void>;

  constructor(
    @InjectKysely() db: Kysely<DB>,
    @Optional() private config?: ConfigRepository,
  ) {
    this.db = db.withTables<DesktopMlTables & DesktopWorkerTables & DesktopQualificationTables>();
    this.events.setMaxListeners(0);
  }

  /**
   * Hears the other processes' wakes. Jobs make tasks and wait for results in the jobs process; desktops claim
   * and answer through the API process. Without this each side only finds out at its next one-second look, and
   * a desktop that could run sixteen tasks at once is fed one or two.
   */
  listen(): Promise<void> {
    if (this.listening || !this.config) return this.listening ?? Promise.resolve();
    // Its own one-connection pool, as the queue's listener has. postgres.js reconnects and re-LISTENs by itself.
    const listener = (this.listener = createQueueClient(this.config.getEnv().database.config, 1));
    this.listening = listener
      .listen(DESKTOP_ML_CHANNEL, (event) => this.wake(event))
      .then(() => {})
      .catch(async () => {
        // Could not connect: waits run to their timeout as before, and the next wait tries again.
        this.listening = undefined;
        this.listener = undefined;
        await listener.end({ timeout: 1 }).catch(() => {});
      });
    return this.listening;
  }

  async onModuleDestroy() {
    await this.listener?.end({ timeout: 1 });
  }

  private wake(event: string): void {
    if (event.startsWith('result:')) {
      this.events.emit(event);
      return;
    }
    this.events.emit('work');
    const workloads = event.startsWith('work:') ? [event.slice(5)] : ['clip', 'face', 'ocr', 'description', 'other'];
    for (const workload of workloads) this.events.emit(`work:${workload}`);
  }

  /**
   * Wakes this process's waiters now and the other processes' through PostgreSQL. Always after the caller's
   * transaction, never inside it (see `wakeClaimLoops`). A lost wake only costs the waiter its timeout.
   */
  // ponytail: one NOTIFY per task made and per result; batch them per tick if NOTIFY ever shows up as a cost.
  private notify(event: string): void {
    this.wake(event);
    void sql`select pg_notify(${DESKTOP_ML_CHANNEL}, ${event})`.execute(this.db).catch(() => {});
  }

  notifyWork(modelKey?: string): void {
    this.notify(modelKey ? `work:${workloadOf(modelKey)}` : 'work');
  }

  private notifyResult(taskId: string): void {
    this.notify(`result:${taskId}`);
  }

  /** Wait until matching work is enqueued, `timeoutMs` elapses, or `signal` aborts. */
  waitForWork(timeoutMs: number, signal?: AbortSignal, modelKeys?: readonly string[]): Promise<void> {
    const events =
      modelKeys && modelKeys.length > 0 ? [...new Set(modelKeys.map((key) => `work:${workloadOf(key)}`))] : ['work'];
    return this.waitForEvents(events, timeoutMs, signal);
  }

  /** Wait until a specific task completes/fails/cancels, `timeoutMs` elapses, or `signal` aborts. */
  waitForResult(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return this.waitForEvents([`result:${taskId}`], timeoutMs, signal);
  }

  private waitForEvents(events: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
    void this.listen();
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    if (timeoutMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        for (const event of events) this.events.off(event, onEvent);
        signal?.removeEventListener('abort', onAbort);
      };
      const onEvent = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal?.reason);
      };
      const timer = setTimeout(onEvent, timeoutMs);
      for (const event of events) this.events.once(event, onEvent);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private lastExpiredSweepAt = 0;

  /** Lock-free check before taking worker/device locks during long-poll retries. */
  async hasPendingWork(modelKeys: readonly string[]): Promise<boolean> {
    if (modelKeys.length === 0) return false;
    const keys = [...new Set(modelKeys.flatMap((key) => equivalentDesktopModelKeys(key)))];
    const { rows } = await sql<{ found: boolean }>`SELECT EXISTS (
      SELECT 1 FROM desktop_ml_task
      WHERE state IN ('pending', 'running') AND "deadlineAt" > clock_timestamp()
        AND "modelKey" = ANY(${keys}::text[])
    ) AS found`.execute(this.db);
    return !!rows[0]?.found;
  }

  async create(request: DesktopMlRequest, maxOpenBytes = MAX_OPEN_TASK_BYTES): Promise<TaskMetadata> {
    if (request.input.length === 0 || request.input.length > 16 * 1024 * 1024)
      throw new Error('desktop_input_size_invalid');
    if (request.deadlineAt.getTime() <= Date.now() || request.deadlineAt.getTime() > Date.now() + 600_000)
      throw new Error('desktop_deadline_invalid');
    const disclosure = request.disclosure === undefined ? null : desktopMlDisclosureSchema.parse(request.disclosure);
    if (Buffer.byteLength(canonicalJson(disclosure)) > 256 * 1024) throw new Error('desktop_authority_too_large');
    const config = jsonObject.parse(request.config);
    const encoded = canonicalJson(config);
    if (Buffer.byteLength(encoded) > 64 * 1024) throw new Error('desktop_config_too_large');
    const identityConfig = stripDesktopV3ConfigEnvelope(config);
    const identityConfigSha256 = sha256(canonicalJson(identityConfig));
    const created = await this.db.transaction().execute(async (db) => {
      // Bounds durable transient inputs across API processes, including expired rows awaiting cleanup. Nothing
      // serializes it: tasks made at the same moment may pass the bound by that many, which is harmless (FL-2202).
      const countOpen = () =>
        db
          .selectFrom('desktop_ml_task')
          .select(db.fn.countAll<string>().as('count'))
          .select(sql<string>`coalesce(sum(octet_length(input)), 0)`.as('bytes'))
          .where('state', '!=', 'consumed')
          .executeTakeFirstOrThrow();
      // a row another transaction holds is left for the next sweep, never waited for
      const sweepExpired = () =>
        sql`DELETE FROM desktop_ml_task WHERE id IN (SELECT id FROM desktop_ml_task
          WHERE "deadlineAt" <= clock_timestamp() FOR UPDATE SKIP LOCKED)`.execute(db);
      const now = performance.now();
      let swept = false;
      if (now - this.lastExpiredSweepAt >= 15_000) {
        await sweepExpired();
        this.lastExpiredSweepAt = now;
        swept = true;
      }
      let count = await countOpen();
      const overCapacity = () =>
        Number(count.count) >= MAX_OPEN_TASKS ||
        (Number(count.count) > 0 && Number(count.bytes) + request.input.length > maxOpenBytes);
      if (!swept && overCapacity()) {
        await sweepExpired();
        this.lastExpiredSweepAt = performance.now();
        count = await countOpen();
      }
      // Bounded by how many and by how much: an input is usually a preview of a few hundred kilobytes, but
      // may be 16 MB, and the count alone would let 256 of those hold 4 GB in the database.
      if (overCapacity()) throw new Error('desktop_broker_busy');
      const row = await db
        .insertInto('desktop_ml_task')
        .values({
          ...request,
          disclosure,
          config,
          configSha256: identityConfigSha256,
          inputSha256: sha256(request.input),
          attemptId: null,
          result: null,
          resultSha256: null,
        })
        .returning(taskColumns)
        .executeTakeFirstOrThrow();
      return row;
    });
    this.notifyWork(created.modelKey);
    return created;
  }

  /**
   * Leases the oldest task this desktop's ready models can run.
   */
  async claim(grant: DesktopWorkerGrant, modelKeys: string[], slots?: number): Promise<DesktopMlClaim | undefined> {
    const claims = await this.claimMany(grant, modelKeys, { slots, maxTasks: 1 });
    return claims[0];
  }

  /**
   * Leases up to `maxTasks` tasks in a single transaction directly against the worker session's ready
   * `modelKeys` (no qualification table join), optionally returning small inputs inline as base64.
   */
  async claimMany(
    grant: DesktopWorkerGrant,
    modelKeys: string[],
    options: DesktopMlClaimOptions = {},
  ): Promise<DesktopMlClaim[]> {
    if (modelKeys.length === 0 || modelKeys.length > 128) return [];
    const { slots, inlineInputMaxBytes = 0, authorizeInput, protocolVersion = 1 } = options;
    const supportsV3 = protocolVersion >= 3;
    const requestedMax = options.maxTasks ?? 1;
    if (slots !== undefined && (!Number.isSafeInteger(slots) || slots < 1)) return [];
    if (!Number.isSafeInteger(requestedMax) || requestedMax < 1 || requestedMax > 16) return [];
    const multiLease = slots !== undefined || requestedMax > 1;
    const claimed = await this.db.transaction().execute(async (db) => {
      // one claim per computer at a time: what it holds is counted against its limits before it gets more
      const worker = await lockDesktopWorker(db, grant, { serialize: true });
      if (!worker) return { claims: [] as DesktopMlClaim[], workerOwnerId: undefined as string | undefined };
      const readyKeys = modelKeys.filter((key) => {
        if (!worker.modelKeys.includes(key)) return false;
        if (!key.includes(':')) return true;
        const workload = workloadOf(key);
        return supportsV3 ? ALLOWED_V3_WORKLOADS.has(workload) : !V3_ONLY_WORKLOADS.has(workload);
      });
      if (readyKeys.length === 0) return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };
      // Preserve real qualification identity for qualification-based workers while allowing direct-mode sessions.
      const liveQualifications = await db
        .selectFrom('desktop_worker_qualification')
        .select(['id', 'modelKey', 'configSha256', 'inputKind', 'expiresAt'])
        .where('deviceId', '=', grant.deviceId)
        .where('sessionId', '=', grant.sessionId)
        .where('authorizationEpoch', '=', grant.authorizationEpoch)
        .where('expiresAt', '>', sql<Date>`clock_timestamp()`)
        .orderBy('expiresAt', 'desc')
        .execute();
      const qualificationFor = (key: string) =>
        liveQualifications.find((row) => row.modelKey === key) ??
        liveQualifications.find((row) => sameModel(key, row.modelKey));
      const matchesKey = (
        task: Pick<TaskMetadata, 'modelKey' | 'configSha256' | 'inputKind' | 'config'>,
        key: string,
      ) => {
        if (!sameModel(task.modelKey, key)) return false;
        if (!supportsV3 && hasV3TaskEnvelope(task.config)) return false;
        const qual = qualificationFor(key);
        return !qual || (qual.configSha256 === task.configSha256 && qual.inputKind === task.inputKind);
      };
      // a kind of work an administrator turned off for desktops is not given out; what is held may finish
      const { switchedOn, chosenForAnother } = await this.placement(db, grant.deviceId);
      let openKeys = readyKeys.filter((key) => switchedOn(key));
      let totalHeld = 0;
      let limits: Record<string, number> = {};
      const heldByWorkload = new Map<string, number>();
      if (multiLease) {
        const held = await this.heldModelKeys(db, grant);
        totalHeld = held.length;
        // Whatever the settings and the desktop say, one desktop never holds more than this.
        if (totalHeld >= MAX_DESKTOP_LEASES) return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };
        limits = await queueLimits(db);
        for (const key of held) {
          const workload = workloadOf(key);
          heldByWorkload.set(workload, (heldByWorkload.get(workload) ?? 0) + 1);
        }
        openKeys = openKeys.filter((key) => {
          const workload = workloadOf(key);
          return (heldByWorkload.get(workload) ?? 0) < (limits[workload] ?? 1);
        });
        if (openKeys.length === 0) return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };
      }
      const busy = multiLease
        ? undefined
        : await db
            .selectFrom('desktop_ml_attempt as attempt')
            .innerJoin('desktop_ml_task as task', 'task.attemptId', 'attempt.id')
            .select(['attempt.id', 'task.modelKey'])
            .forUpdate('task')
            .where('attempt.deviceId', '=', grant.deviceId)
            .where('attempt.authorizationEpoch', '=', grant.authorizationEpoch)
            .where('attempt.expiresAt', '>', sql<Date>`clock_timestamp()`)
            .where('attempt.outcome', 'is', null)
            .where('task.state', '=', 'running')
            .where('task.deadlineAt', '>', sql<Date>`clock_timestamp()`)
            .limit(1)
            .executeTakeFirst();
      if (busy) {
        const attempt = await db
          .selectFrom('desktop_ml_attempt')
          .selectAll()
          .where('id', '=', busy.id)
          .executeTakeFirstOrThrow();
        if (attempt.workerSessionId !== grant.sessionId)
          return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };
        const task = await db
          .selectFrom('desktop_ml_task')
          .select(taskColumns)
          .where('id', '=', attempt.taskId)
          .where(mayRun(worker))
          .executeTakeFirst();
        if (!task) return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };
        const matchedKey = readyKeys.find((key) => matchesKey(task, key));
        if (!matchedKey) return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };
        const qual =
          (attempt.qualificationId
            ? liveQualifications.find((row) => row.id === attempt.qualificationId)
            : undefined) ?? qualificationFor(matchedKey);
        return {
          workerOwnerId: worker.ownerId,
          claims: [
            {
              task,
              attempt,
              qualificationId: attempt.qualificationId ?? qual?.id ?? null,
              workerModelKey: matchedKey,
              qualificationExpiresAt: qual ? new Date(qual.expiresAt) : null,
              resumed: true,
            },
          ],
        };
      }

      const maxBatch = multiLease ? Math.min(requestedMax, slots ?? requestedMax, MAX_DESKTOP_LEASES - totalHeld) : 1;
      if (maxBatch <= 0) return { claims: [] as DesktopMlClaim[], workerOwnerId: worker.ownerId };

      const claims: DesktopMlClaim[] = [];
      const claimedTaskIds: string[] = [];
      while (claims.length < maxBatch && openKeys.length > 0) {
        const eligibleTaskModelKeys = [...new Set(openKeys.flatMap((key) => [...equivalentDesktopModelKeys(key)]))];
        const remainingBatch = maxBatch - claims.length;
        const candidates = await db
          .selectFrom('desktop_ml_task')
          .select(taskColumns)
          .where(mayRun(worker))
          .where(notForAnother(chosenForAnother(eligibleTaskModelKeys)))
          .where((eb) => {
            if (liveQualifications.length === 0) return eb('modelKey', 'in', eligibleTaskModelKeys);
            return eb.or(
              openKeys.map((key) => {
                const equivalents = [...equivalentDesktopModelKeys(key)];
                const qual = qualificationFor(key);
                return qual
                  ? eb.and([
                      eb('modelKey', 'in', equivalents),
                      eb('configSha256', '=', qual.configSha256),
                      eb('inputKind', '=', qual.inputKind),
                    ])
                  : eb('modelKey', 'in', equivalents);
              }),
            );
          })
          .$if(claimedTaskIds.length > 0, (query) => query.where('id', 'not in', claimedTaskIds))
          .where('deadlineAt', '>', sql<Date>`clock_timestamp()`)
          .where((eb) =>
            eb.or([
              eb('state', '=', 'pending'),
              eb.and([
                eb('state', '=', 'running'),
                eb.exists(
                  eb
                    .selectFrom('desktop_ml_attempt')
                    .select('id')
                    .whereRef('desktop_ml_attempt.id', '=', 'desktop_ml_task.attemptId')
                    .where('expiresAt', '<=', sql<Date>`clock_timestamp()`),
                ),
              ]),
            ]),
          )
          .$if(!supportsV3, (query) =>
            query.where(
              sql<boolean>`NOT (desktop_ml_task.config ?| ARRAY['runtimeOptions', 'inputGrant', 'priority'])`,
            ),
          )
          .orderBy(sql`COALESCE((desktop_ml_task.config ->> 'priority')::int, 0)`, 'desc')
          .orderBy('createdAt', 'asc')
          .limit(remainingBatch)
          .forUpdate()
          .skipLocked()
          .execute();
        if (candidates.length === 0) break;

        let saturatedAnyWorkload = false;
        for (const task of candidates) {
          const workerModelKey = openKeys.find((key) => matchesKey(task, key));
          if (!workerModelKey) continue;
          if (multiLease) {
            const workload = workloadOf(workerModelKey);
            const heldCount = heldByWorkload.get(workload) ?? 0;
            if (heldCount >= (limits[workload] ?? 1) || totalHeld >= MAX_DESKTOP_LEASES) {
              saturatedAnyWorkload = true;
              continue;
            }
            heldByWorkload.set(workload, heldCount + 1);
            totalHeld += 1;
            if (heldCount + 1 >= (limits[workload] ?? 1)) saturatedAnyWorkload = true;
          }
          if (task.attemptId)
            await db
              .updateTable('desktop_ml_attempt')
              .set({ outcome: 'expired' })
              .where('id', '=', task.attemptId)
              .execute();
          const qual = qualificationFor(workerModelKey);
          const attempt = await db
            .insertInto('desktop_ml_attempt')
            .values({
              taskId: task.id,
              deviceId: grant.deviceId,
              workerSessionId: grant.sessionId,
              qualificationId: qual?.id ?? null,
              authorizationEpoch: grant.authorizationEpoch,
              generation: task.generation + 1,
              // when the lease was made, not when this transaction began: failures are grouped by it
              createdAt: sql<Date>`clock_timestamp()`,
              expiresAt: leaseEnd(new Date(task.deadlineAt), new Date(worker.expiresAt)),
              outcome: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          await db
            .updateTable('desktop_ml_task')
            .set({ state: 'running', generation: attempt.generation, attemptId: attempt.id })
            .where('id', '=', task.id)
            .execute();
          claimedTaskIds.push(task.id);
          const updatedTask: TaskMetadata = {
            ...task,
            state: 'running',
            generation: attempt.generation,
            attemptId: attempt.id,
          };
          claims.push({
            task: updatedTask,
            attempt,
            qualificationId: qual?.id ?? null,
            workerModelKey,
            qualificationExpiresAt: qual ? new Date(qual.expiresAt) : null,
            resumed: false,
          });
        }
        if (!multiLease || !saturatedAnyWorkload) break;
        openKeys = openKeys.filter((key) => {
          const workload = workloadOf(key);
          return (heldByWorkload.get(workload) ?? 0) < (limits[workload] ?? 1);
        });
      }
      return { claims, workerOwnerId: worker.ownerId };
    });

    if (inlineInputMaxBytes > 0 && claimed.claims.length > 0 && claimed.workerOwnerId) {
      await this.attachInlineInputs(claimed.claims, claimed.workerOwnerId, inlineInputMaxBytes, authorizeInput);
    }
    return claimed.claims;
  }

  /**
   * For each of `modelKeys` this worker is ready for: how many tasks `claimMany` could lease under it right
   * now, at most `PENDING_COUNT_CAP`. Same eligibility as a claim (equivalent keys, qualification identity,
   * the v3 workload filter, the owner or household rule, and the queued state), without the per-workload
   * lease limits. For protocol v3, also reports bounded waiting/deferred server queue jobs for non-held
   * wave models so multi-wave desktops that register only their active wave can still see waiting work for
   * other waves. Read-only: it leases and writes nothing.
   */
  async pendingCounts(
    grant: DesktopWorkerGrant,
    modelKeys: readonly string[],
    protocolVersion = 1,
  ): Promise<Record<string, number>> {
    if (modelKeys.length === 0 || modelKeys.length > 128) return {};
    const supportsV3 = protocolVersion >= 3;
    const uniqueKeys = [...new Set(modelKeys)];
    const holds = supportsV3
      ? await this.readyHolds(grant.deviceId, uniqueKeys)
      : { held: new Set<string>(), expired: new Set<string>() };
    return this.db.transaction().execute(async (db) => {
      const worker = await lockDesktopWorker(db, grant);
      if (!worker) return {};
      const { switchedOn, chosenForAnother } = await this.placement(db, grant.deviceId);
      const readyKeys = uniqueKeys.filter((key) => {
        if (!worker.modelKeys.includes(key) || !switchedOn(key)) return false;
        if (!key.includes(':')) return true;
        const workload = workloadOf(key);
        return supportsV3 ? ALLOWED_V3_WORKLOADS.has(workload) : !V3_ONLY_WORKLOADS.has(workload);
      });
      const v3Keys = supportsV3
        ? uniqueKeys.filter((key) => {
            if (holds.held.has(key) || !switchedOn(key) || chosenForAnother([key]).length > 0) return false;
            if (!key.includes(':')) return true;
            return ALLOWED_V3_WORKLOADS.has(workloadOf(key));
          })
        : [];
      if (readyKeys.length === 0 && v3Keys.length === 0) return {};

      const pending: Record<string, number> = {};
      if (readyKeys.length > 0) {
        const liveQualifications = await db
          .selectFrom('desktop_worker_qualification')
          .select(['modelKey', 'configSha256', 'inputKind', 'expiresAt'])
          .where('deviceId', '=', grant.deviceId)
          .where('sessionId', '=', grant.sessionId)
          .where('authorizationEpoch', '=', grant.authorizationEpoch)
          .where('expiresAt', '>', sql<Date>`clock_timestamp()`)
          .orderBy('expiresAt', 'desc')
          .execute();
        const qualificationFor = (key: string) =>
          liveQualifications.find((row) => row.modelKey === key) ??
          liveQualifications.find((row) => sameModel(key, row.modelKey));
        const eligibleTaskModelKeys = [...new Set(readyKeys.flatMap((key) => [...equivalentDesktopModelKeys(key)]))];
        const groups = await db
          .selectFrom('desktop_ml_task')
          .select(['modelKey', 'configSha256', 'inputKind'])
          .select(db.fn.countAll<string>().as('count'))
          .where('modelKey', 'in', eligibleTaskModelKeys)
          .where(mayRun(worker))
          .where(notForAnother(chosenForAnother(eligibleTaskModelKeys)))
          .where('deadlineAt', '>', sql<Date>`clock_timestamp()`)
          .where((eb) =>
            eb.or([
              eb('state', '=', 'pending'),
              eb.and([
                eb('state', '=', 'running'),
                eb.exists(
                  eb
                    .selectFrom('desktop_ml_attempt')
                    .select('id')
                    .whereRef('desktop_ml_attempt.id', '=', 'desktop_ml_task.attemptId')
                    .where('expiresAt', '<=', sql<Date>`clock_timestamp()`),
                ),
              ]),
            ]),
          )
          .$if(!supportsV3, (query) =>
            query.where(
              sql<boolean>`NOT (desktop_ml_task.config ?| ARRAY['runtimeOptions', 'inputGrant', 'priority'])`,
            ),
          )
          .groupBy(['modelKey', 'configSha256', 'inputKind'])
          .execute();
        for (const key of readyKeys) {
          const qual = qualificationFor(key);
          let count = 0;
          for (const group of groups) {
            if (!sameModel(group.modelKey, key)) continue;
            if (qual && (qual.configSha256 !== group.configSha256 || qual.inputKind !== group.inputKind)) continue;
            count += Number(group.count);
          }
          pending[key] = Math.min(count, PENDING_COUNT_CAP);
        }
      }

      if (supportsV3 && v3Keys.length > 0) {
        const workloadSpecs = [...new Set(v3Keys.map(workloadOf))]
          .map((workload) => {
            const spec = WORKLOAD_JOB_SPECS[workload];
            return spec ? { workload, queue: spec.queue, names: [...spec.names] } : undefined;
          })
          .filter((item): item is { workload: string; queue: string; names: string[] } => Boolean(item));
        const queuedByWorkload = new Map<string, number>();
        if (workloadSpecs.length > 0) {
          const values = sql.join(
            workloadSpecs.map((item) => sql`(${item.workload}::text, ${item.queue}::text, ${item.names}::text[])`),
          );
          const ownerCondition = worker.household
            ? sql``
            : sql`AND j.data->>'id' ~ ${UUID_TEXT_PATTERN} AND EXISTS (
                SELECT 1 FROM asset a
                WHERE a.id = (j.data->>'id')::uuid AND a."ownerId" = ${worker.ownerId}::uuid AND a."deletedAt" IS NULL
              )`;
          const { rows } = await sql<{ workload: string; count: number }>`
            SELECT req.workload, cnt.n AS count
            FROM (VALUES ${values}) AS req(workload, queue, names)
            JOIN job_queue q ON q.name = req.queue AND NOT q.paused
            CROSS JOIN LATERAL (
              SELECT count(*)::int AS n FROM (
                SELECT 1 FROM job j
                WHERE j.queue = req.queue
                  AND j.name = ANY(req.names)
                  AND j.state = 'pending'
                  AND j."availableAt" <> 'infinity'::timestamptz
                  AND j."cancelRequestedAt" IS NULL
                  AND (j."dependencyReason" IS NULL OR j."dependencyReason" IN ('destination-unavailable', 'destination-capacity'))
                  ${ownerCondition}
                LIMIT ${PENDING_COUNT_CAP}
              ) bounded
            ) cnt`.execute(db);
          for (const row of rows) {
            queuedByWorkload.set(row.workload, Number(row.count));
          }
        }
        for (const key of v3Keys) {
          const queued = queuedByWorkload.get(workloadOf(key)) ?? 0;
          pending[key] = Math.min((pending[key] ?? 0) + queued, PENDING_COUNT_CAP);
        }
      }
      return pending;
    });
  }

  /**
   * Reads inline task inputs in a separate post-commit read transaction so authorizeInput (which locks
   * desktop_clip_index FOR SHARE) never runs while holding desktop_ml_task FOR UPDATE,
   * and wraps each authorizeInput call in a SAVEPOINT so a SQL error never poisons the transaction (25P02).
   */
  private async attachInlineInputs(
    claims: DesktopMlClaim[],
    workerOwnerId: string,
    inlineInputMaxBytes: number,
    authorizeInput?: (task: TaskMetadata, tx: Transaction<DB>) => Promise<void>,
  ): Promise<void> {
    // Keep cross-account household inputs on the separate GET /input path.
    const eligible = claims.filter((claim) => claim.task.ownerId === workerOwnerId);
    if (eligible.length === 0) return;
    await this.db.transaction().execute(async (db) => {
      const hasSql = typeof (db as { executeQuery?: unknown })?.executeQuery === 'function';
      for (const claim of eligible) {
        if (authorizeInput) {
          if (hasSql) await sql`SAVEPOINT inline_input_auth`.execute(db);
          try {
            await authorizeInput(claim.task, db as unknown as Transaction<DB>);
            if (hasSql) await sql`RELEASE SAVEPOINT inline_input_auth`.execute(db);
          } catch {
            if (hasSql) await sql`ROLLBACK TO SAVEPOINT inline_input_auth`.execute(db);
            continue;
          }
        }
        const inlineRow = await db
          .selectFrom('desktop_ml_task')
          .select('input')
          .where('id', '=', claim.task.id)
          .where('state', '=', 'running')
          .where('attemptId', '=', claim.attempt.id)
          .where(sql<boolean>`input IS NOT NULL AND octet_length(input) <= ${inlineInputMaxBytes}`)
          .executeTakeFirst();
        if (inlineRow?.input) {
          claim.inputBase64 = inlineRow.input.toString('base64');
        }
      }
    });
  }

  /** FL-2538: what an administrator lets this computer be given: the kinds turned on, and the ones not another's. */
  private async placement(transaction: unknown, deviceId: string) {
    const db = transaction as Kysely<DB>;
    const choices = await readDesktopChoices(db);
    const stored = DesktopCategorySwitchesSchema.safeParse(
      await new SystemMetadataRepository(db).get(DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey),
    );
    const switches = stored.success ? stored.data : undefined;
    return {
      switchedOn: (key: string) => {
        const workload = normalizeDesktopWorkloadKey(workloadOf(key));
        return !workload || isDesktopWorkloadCategoryEnabled(switches, workload);
      },
      chosenForAnother: (keys: readonly string[]) =>
        keys.filter((key) => {
          const chosen = chosenDesktop(choices, key);
          return chosen !== undefined && chosen !== deviceId;
        }),
    };
  }

  /** The model key of each task this desktop holds a live lease for. */
  private async heldModelKeys(
    db: Transaction<DesktopMlDatabase>,
    grant: Pick<DesktopWorkerGrant, 'deviceId' | 'authorizationEpoch'>,
  ): Promise<string[]> {
    const rows = await db
      .selectFrom('desktop_ml_attempt as attempt')
      .innerJoin('desktop_ml_task as task', 'task.attemptId', 'attempt.id')
      .select('task.modelKey')
      .where('attempt.deviceId', '=', grant.deviceId)
      .where('attempt.authorizationEpoch', '=', grant.authorizationEpoch)
      .where('attempt.expiresAt', '>', sql<Date>`clock_timestamp()`)
      .where('attempt.outcome', 'is', null)
      .where('task.state', '=', 'running')
      .where('task.deadlineAt', '>', sql<Date>`clock_timestamp()`)
      .execute();
    return rows.map((row) => row.modelKey);
  }

  /**
   * The administrator's Jobs setting for each kind of work a desktop does: how many tasks of that work one
   * desktop may hold at once, sent to it in the inventory.
   */
  workloadConcurrency(): Promise<Record<string, number>> {
    return queueLimits(this.db);
  }

  input(
    grant: DesktopWorkerGrant,
    attemptId: string,
    authorize: (task: TaskMetadata, tx: Transaction<DB>) => Promise<void>,
  ): Promise<Buffer | undefined> {
    return this.db.transaction().execute(async (db) => {
      const household = await desktopHouseholdDevices(db);
      const pending = await db
        .selectFrom('desktop_ml_task as task')
        .innerJoin('desktop_ml_attempt as attempt', 'task.attemptId', 'attempt.id')
        .innerJoin('desktop_device as device', 'device.id', 'attempt.deviceId')
        .select(taskColumns.map((column) => `task.${column}` as const))
        .where('attempt.id', '=', attemptId)
        .where('attempt.deviceId', '=', grant.deviceId)
        .where('attempt.workerSessionId', '=', grant.sessionId)
        .where('attempt.authorizationEpoch', '=', grant.authorizationEpoch)
        .where((eb) =>
          household.length > 0
            ? eb.or([eb('device.userId', '=', eb.ref('task.ownerId')), eb('device.id', 'in', household)])
            : eb('device.userId', '=', eb.ref('task.ownerId')),
        )
        .whereRef('attempt.generation', '=', 'task.generation')
        .where('attempt.outcome', 'is', null)
        .where('attempt.expiresAt', '>', sql<Date>`clock_timestamp()`)
        .where('task.state', '=', 'running')
        .where('task.deadlineAt', '>', sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (!pending) return;
      // Match activation/publication lock order before taking any worker row, then recheck after locking the task.
      await authorize(pending, db);
      return this.withAttempt(
        grant,
        attemptId,
        async (tx, task) => {
          await authorize(task, tx);
          const row = await tx
            .selectFrom('desktop_ml_task')
            .select('input')
            .where('id', '=', task.id)
            .executeTakeFirst();
          return row?.input ?? undefined;
        },
        'running',
        db,
      );
    });
  }

  async heartbeat(grant: DesktopWorkerGrant, attemptId: string): Promise<boolean> {
    return (await this.heartbeatLease(grant, attemptId)) !== undefined;
  }

  heartbeatLease(grant: DesktopWorkerGrant, attemptId: string): Promise<Date | undefined> {
    return this.withAttempt(grant, attemptId, async (db, task, credentialExpiry) => {
      const attempt = await db
        .updateTable('desktop_ml_attempt')
        .set({ expiresAt: leaseEnd(new Date(task.deadlineAt), credentialExpiry) })
        .where('id', '=', attemptId)
        .returning('expiresAt')
        .executeTakeFirstOrThrow();
      return new Date(attempt.expiresAt);
    });
  }

  async readAttemptInput(
    grant: DesktopWorkerGrant,
    attemptId: string,
    authorize: (task: TaskMetadata, tx: Transaction<DB>) => Promise<void>,
  ): Promise<{ task: TaskMetadata; input: Buffer | undefined } | undefined> {
    return this.db.transaction().execute(async (db) => {
      const household = await desktopHouseholdDevices(db);
      const pending = await db
        .selectFrom('desktop_ml_task as task')
        .innerJoin('desktop_ml_attempt as attempt', 'task.attemptId', 'attempt.id')
        .innerJoin('desktop_device as device', 'device.id', 'attempt.deviceId')
        .select(taskColumns.map((column) => `task.${column}` as const))
        .where('attempt.id', '=', attemptId)
        .where('attempt.deviceId', '=', grant.deviceId)
        .where('attempt.workerSessionId', '=', grant.sessionId)
        .where('attempt.authorizationEpoch', '=', grant.authorizationEpoch)
        .where((eb) =>
          household.length > 0
            ? eb.or([eb('device.userId', '=', eb.ref('task.ownerId')), eb('device.id', 'in', household)])
            : eb('device.userId', '=', eb.ref('task.ownerId')),
        )
        .whereRef('attempt.generation', '=', 'task.generation')
        .where('attempt.outcome', 'is', null)
        .where('attempt.expiresAt', '>', sql<Date>`clock_timestamp()`)
        .where('task.state', '=', 'running')
        .where('task.deadlineAt', '>', sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (!pending) return;
      await authorize(pending, db);
      return this.withAttempt(
        grant,
        attemptId,
        async (tx, task) => {
          await authorize(task, tx);
          const row = await tx
            .selectFrom('desktop_ml_task')
            .select('input')
            .where('id', '=', task.id)
            .executeTakeFirst();
          return { task, input: row?.input ?? undefined };
        },
        'running',
        db,
      );
    });
  }

  /** Stages a result only. The NAS dispatcher must revalidate asset/route authority before adopting it. */
  async complete(
    grant: DesktopWorkerGrant,
    attemptId: string,
    value: Record<string, unknown>,
    /** Throws when the result is not what this task's model returns; nothing is staged then. */
    validate?: (task: Pick<Task, 'modelKey' | 'inputKind'>, result: Record<string, unknown>) => void,
    maxResultBytes = 4 * 1024 * 1024,
  ): Promise<boolean> {
    const result = jsonObject.parse(value);
    const encoded = canonicalJson(result);
    if (Buffer.byteLength(encoded) > maxResultBytes) throw new Error('desktop_result_too_large');
    const resultSha256 = sha256(encoded);
    let completedTaskId: string | undefined;
    const accepted = await this.withAttempt(grant, attemptId, async (db, task) => {
      validate?.(task, result);
      await db
        .updateTable('desktop_ml_task')
        .set({ state: 'completed', result, resultSha256, input: null })
        .where('id', '=', task.id)
        .execute();
      await db.updateTable('desktop_ml_attempt').set({ outcome: 'completed' }).where('id', '=', attemptId).execute();
      completedTaskId = task.id;
      return true;
    });
    if (accepted) {
      if (completedTaskId) this.notifyResult(completedTaskId);
      return true;
    }
    return (
      (await this.withAttempt(
        grant,
        attemptId,
        (_db, task) => Promise.resolve(task.resultSha256 === resultSha256),
        'finished',
      )) ?? false
    );
  }

  /**
   * The desktop gives up this attempt. `cancelled` (the person paused the desktop) puts the task straight back
   * in line; any other code counts toward the three failures after which the task itself fails, and so does
   * a `cancelled` once the task was handed back `DESKTOP_CANCELS_PER_TASK` times.
   */
  async fail(
    grant: DesktopWorkerGrant,
    attemptId: string,
    code: DesktopFailureCode = 'inference-failed',
  ): Promise<boolean> {
    let failedTaskId: string | undefined;
    let failedModelKey: string | undefined;
    let requeued = false;
    const accepted =
      (await this.withAttempt(grant, attemptId, async (db, task) => {
        let outcome: 'cancelled' | 'failed' = code === 'cancelled' ? 'cancelled' : 'failed';
        if (outcome === 'cancelled') {
          // A task that is only ever handed back would never end: past the cap a hand-back is a failed attempt.
          const { cancelled } = await db
            .selectFrom('desktop_ml_attempt')
            .select(db.fn.countAll<string>().as('cancelled'))
            .where('taskId', '=', task.id)
            .where('outcome', '=', 'cancelled')
            .executeTakeFirstOrThrow();
          if (Number(cancelled) >= DESKTOP_CANCELS_PER_TASK) outcome = 'failed';
        }
        await db.updateTable('desktop_ml_attempt').set({ outcome }).where('id', '=', attemptId).execute();
        const { failed } = await db
          .selectFrom('desktop_ml_attempt')
          .select(db.fn.countAll<string>().as('failed'))
          .where('taskId', '=', task.id)
          .where('outcome', '=', 'failed')
          .executeTakeFirstOrThrow();
        const exhausted = Number(failed) >= 3;
        await db
          .updateTable('desktop_ml_task')
          .set({
            state: exhausted ? 'failed' : 'pending',
            attemptId: null,
            input: exhausted ? null : sql<Buffer>`input`,
          })
          .where('id', '=', task.id)
          .execute();
        failedTaskId = task.id;
        failedModelKey = task.modelKey;
        requeued = !exhausted;
        return true;
      })) ?? false;
    if (accepted) {
      if (failedTaskId) this.notifyResult(failedTaskId);
      if (requeued) this.notifyWork(failedModelKey);
    }
    return accepted;
  }

  /** The model key of the task behind one of this desktop's attempts, for the log line of a refusal. */
  async attemptModelKey(grant: Pick<DesktopWorkerGrant, 'deviceId'>, attemptId: string): Promise<string | undefined> {
    const info = await this.attemptTaskInfo(grant, attemptId);
    return info?.modelKey;
  }

  async attemptTaskInfo(
    grant: Pick<DesktopWorkerGrant, 'deviceId'>,
    attemptId: string,
  ): Promise<{ taskId: string; modelKey: string; createdAt: Date } | undefined> {
    const row = await this.db
      .selectFrom('desktop_ml_attempt as attempt')
      .innerJoin('desktop_ml_task as task', 'task.id', 'attempt.taskId')
      .select(['attempt.taskId', 'task.modelKey', 'attempt.createdAt'])
      .where('attempt.id', '=', attemptId)
      .where('attempt.deviceId', '=', grant.deviceId)
      .executeTakeFirst();
    return row ? { taskId: row.taskId, modelKey: row.modelKey, createdAt: row.createdAt } : undefined;
  }

  /**
   * Takes a model away from a desktop that keeps failing it. Its qualification goes, so it is offered no more
   * of that work until it qualifies again (the next inventory still lists the model), and it cannot qualify
   * for it again until `DESKTOP_REQUALIFY_HOLD_SECONDS` have passed.
   */
  async withdraw(grant: DesktopWorkerGrant, taskModelKey: string): Promise<boolean> {
    const keys = [...equivalentDesktopModelKeys(taskModelKey)];
    let requeued = false;
    const withdrawn = await this.db.transaction().execute(async (db) => {
      const worker = await lockDesktopWorker(db, grant, { serialize: true });
      if (!worker) return false;
      await db
        .deleteFrom('desktop_worker_qualification')
        .where('deviceId', '=', grant.deviceId)
        .where('sessionId', '=', grant.sessionId)
        .where('modelKey', 'in', keys)
        .execute();
      const kept = worker.modelKeys.filter((key) => !keys.includes(key));
      await db
        .updateTable('desktop_worker_session')
        .set({ modelKeys: sql<string[]>`${kept}::jsonb` })
        .where('id', '=', grant.sessionId)
        .execute();
      // The other tasks of this model it still holds go straight back in line for another desktop: without
      // its model grant it can no longer finish them, and they would wait for their leases to run out.
      // Task rows are locked before attempt rows everywhere in this file (`withAttempt`, `cancel`).
      const { rows: stranded } = await sql<{ id: string; attemptId: string }>`
        SELECT t.id, t."attemptId" FROM desktop_ml_task t JOIN desktop_ml_attempt a ON a.id=t."attemptId"
        WHERE t.state='running' AND a."deviceId"=${grant.deviceId} AND a.outcome IS NULL
          AND t."modelKey"=ANY(${keys}::text[]) ORDER BY t.id FOR UPDATE OF t`.execute(db);
      if (stranded.length > 0) {
        await sql`UPDATE desktop_ml_attempt SET outcome='cancelled'
          WHERE id=ANY(${stranded.map((row) => row.attemptId)}::uuid[]) AND outcome IS NULL`.execute(db);
        await sql`UPDATE desktop_ml_task SET state='pending', "attemptId"=NULL
          WHERE id=ANY(${stranded.map((row) => row.id)}::uuid[]) AND state='running'`.execute(db);
        requeued = true;
      }
      await this.changeFailures(db, (failures, now) => {
        failures[failureKey(grant.deviceId, taskModelKey)] = {
          failures: 0,
          at: now.toISOString(),
          heldUntil: new Date(now.getTime() + DESKTOP_REQUALIFY_HOLD_SECONDS * 1000).toISOString(),
        };
      });
      return kept.length !== worker.modelKeys.length;
    });
    if (requeued) this.notifyWork(taskModelKey);
    return withdrawn;
  }

  /**
   * Counts one more failure in a row for this desktop and model, and returns the count. Kept in the database
   * (one small `system_metadata` record), so it is the same for every API process and survives a restart.
   *
   * Every failure counts. A runtime that crashes with several tasks in hand is one failure because the
   * desktop says so: it reports `model-unavailable` for one task and `cancelled` for the others. With
   * `stop`, the failure is that crash: the tasks handed back after it, with no lease in between, belong to
   * it and are not counted as a hand-back (`countCancel`). The other order is the same: a `cancelled` of
   * the same stop that was counted as a hand-back is taken back, and one that was already counted as a
   * failure is this failure. Only one crash report is taken that way: a second one counts.
   */
  countFailure(grant: Pick<DesktopWorkerGrant, 'deviceId'>, taskModelKey: string, stop = false): Promise<number> {
    const key = failureKey(grant.deviceId, taskModelKey);
    return this.db.transaction().execute(async (db) => {
      // under the lock, so a stop counted meanwhile is seen and an older lease never replaces its mark
      await this.lockFailures(db);
      const cancelLease = stop ? await this.lastLease(db, grant, taskModelKey) : undefined;
      let count = 0;
      await this.changeFailures(db, (failures, now) => {
        const known = failures[key];
        // A crash whose hand-backs were reported first: that stop is this failure, once, and no hand-back.
        const { stopFailed, ...rest } = known ?? { failures: 0, at: now.toISOString() };
        const handedBack = !!cancelLease && rest.cancelLease === cancelLease ? stopFailed : undefined;
        if (handedBack) {
          count = rest.failures;
          failures[key] = rest;
          return;
        }
        count = rest.failures + 1;
        failures[key] = {
          ...rest,
          ...(stopFailed !== undefined && !cancelLease && { stopFailed }),
          // the window goes with its only hand-back, so the next one starts its own
          ...(handedBack === false &&
            ((rest.cancels ?? 1) > 1 ? { cancels: rest.cancels! - 1 } : { cancels: 0, cancelsFrom: undefined })),
          failures: count,
          at: now.toISOString(),
          ...(cancelLease && { cancelLease }),
        };
      });
      return count;
    });
  }

  /** When this desktop was last given a task of the model: UTC with microseconds, so two leases never tie. */
  private async lastLease(
    db: Transaction<DesktopMlDatabase>,
    grant: Pick<DesktopWorkerGrant, 'deviceId'>,
    taskModelKey: string,
  ): Promise<string> {
    const { rows } = await sql<{ at: string | null }>`
      SELECT to_char(max(a."createdAt") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM desktop_ml_attempt a JOIN desktop_ml_task t ON t.id=a."taskId"
      WHERE a."deviceId"=${grant.deviceId}
        AND t."modelKey"=ANY(${[...equivalentDesktopModelKeys(taskModelKey)]}::text[])`.execute(db);
    return rows[0]?.at ?? '';
  }

  /**
   * Counts a task handed back (`cancelled`) by this desktop for this model, and returns how many hand-backs
   * the current window holds. The window is `DESKTOP_CANCEL_WINDOW_SECONDS` from its first hand-back.
   *
   * Hand-backs with no lease of this model given to the desktop in between are one: a stop, a pause, or the
   * tasks a crash left, however many were in hand. Only the first of them is counted and returns the count;
   * the others return 0, so one stop is never more than one hand-back, below the cap or above it. A desktop
   * that takes a task and hands it back is counted each time.
   *
   * The record keeps the newest lease seen when a stop was counted, and a later hand-back is the same stop
   * only if no newer lease exists. The time the stop was written is not used: a lease made while the stop
   * was being counted would look older than it and its hand-back would be lost.
   */
  countCancel(grant: Pick<DesktopWorkerGrant, 'deviceId'>, taskModelKey: string): Promise<number> {
    const key = failureKey(grant.deviceId, taskModelKey);
    return this.db.transaction().execute(async (db) => {
      await this.lockFailures(db);
      const leasedAt = await this.lastLease(db, grant, taskModelKey);
      let count = 0;
      await this.changeFailures(db, (failures, now) => {
        const known = failures[key] ?? { failures: 0, at: now.toISOString() };
        const open =
          !!known.cancelsFrom &&
          now.getTime() - new Date(known.cancelsFrom).getTime() < DESKTOP_CANCEL_WINDOW_SECONDS * 1000;
        // records written before `cancelLease` existed have only the time the stop was written
        const sameStop = known.cancelLease
          ? leasedAt <= known.cancelLease
          : open && !!known.cancelAt && leasedAt < known.cancelAt;
        if (sameStop) return;
        count = open ? (known.cancels ?? 0) + 1 : 1;
        failures[key] = {
          ...known,
          cancels: count,
          cancelsFrom: open ? known.cancelsFrom : now.toISOString(),
          cancelAt: now.toISOString(),
          cancelLease: leasedAt,
          stopFailed: count > DESKTOP_CANCELS_BEFORE_FAILURE,
        };
      });
      return count;
    });
  }

  /** A result the desktop got right ends its run of failures for that model. */
  async clearFailures(grant: Pick<DesktopWorkerGrant, 'deviceId'>, taskModelKey: string): Promise<void> {
    const key = failureKey(grant.deviceId, taskModelKey);
    // Nearly every result finds nothing to clear: look before taking the lock.
    const known = (await this.readFailures(this.db))[key];
    if (!known?.failures && !known?.cancels) return;
    await this.db.transaction().execute((db) =>
      this.changeFailures(db, (failures) => {
        const { heldUntil, at } = failures[key] ?? {};
        if (heldUntil && at) failures[key] = { failures: 0, at, heldUntil };
        else delete failures[key];
      }),
    );
  }

  /** Until when this desktop may not qualify for a model again (any of `modelKeys`), if it is being held back. */
  async heldUntil(deviceId: string, modelKeys: readonly string[]): Promise<Date | undefined> {
    const failures = await this.readFailures(this.db);
    const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(this.db);
    const until = modelKeys
      .map((modelKey) => failures[failureKey(deviceId, modelKey)]?.heldUntil)
      .filter((value): value is string => !!value)
      .map((value) => new Date(value))
      .filter((value) => value.getTime() > new Date(rows[0].now).getTime())
      .toSorted((a, b) => b.getTime() - a.getTime());
    return until[0];
  }

  /**
   * Which of `modelKeys` the server took away from this computer and has not granted again. The desktop's
   * own count starts again each time it sets up, so it can still believe it holds such a model.
   */
  async withdrawnModels(deviceId: string, modelKeys: readonly string[]): Promise<string[]> {
    const failures = await this.readFailures(this.db);
    return modelKeys.filter((modelKey) =>
      equivalentDesktopModelKeys(modelKey).some((key) => failures[failureKey(deviceId, key)]?.heldUntil),
    );
  }

  /** The model was granted to this computer again: the withdrawal is over. */
  async clearWithdrawal(deviceId: string, modelKey: string): Promise<void> {
    const keys = equivalentDesktopModelKeys(modelKey).map((key) => failureKey(deviceId, key));
    const failures = await this.readFailures(this.db);
    if (keys.every((key) => !failures[key])) return;
    await this.db.transaction().execute((db) =>
      this.changeFailures(db, (current) => {
        for (const key of keys) delete current[key];
      }),
    );
  }

  /**
   * For a readiness refresh, from one read of the failure record: which of `modelKeys` this desktop is held
   * back from (any equivalent key under an active hold), and which carry a withdrawal that has run out.
   */
  async readyHolds(
    deviceId: string,
    modelKeys: readonly string[],
  ): Promise<{ held: Set<string>; expired: Set<string> }> {
    const held = new Set<string>();
    const expired = new Set<string>();
    if (modelKeys.length === 0) return { held, expired };
    const failures = await this.readFailures(this.db);
    // Nearly every refresh finds no holds at all: only ask the database for the time when there are some.
    if (Object.values(failures).every((entry) => !entry?.heldUntil)) return { held, expired };
    const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(this.db);
    const nowMs = new Date(rows[0].now).getTime();
    for (const modelKey of modelKeys) {
      for (const key of equivalentDesktopModelKeys(modelKey)) {
        const heldUntil = failures[failureKey(deviceId, key)]?.heldUntil;
        if (!heldUntil) continue;
        if (Date.parse(heldUntil) > nowMs) held.add(modelKey);
        else expired.add(modelKey);
      }
    }
    return { held, expired };
  }

  /**
   * Clears only expired withdrawal markers on readiness refresh, in one write for all of `modelKeys`,
   * preserving consecutive failure and cancellation counts for models that were never withdrawn as well as
   * any active holds.
   */
  async clearExpiredWithdrawals(deviceId: string, modelKeys: readonly string[]): Promise<void> {
    const keys = [
      ...new Set(
        modelKeys.flatMap((modelKey) => equivalentDesktopModelKeys(modelKey).map((key) => failureKey(deviceId, key))),
      ),
    ];
    if (keys.length === 0) return;
    await this.db.transaction().execute((db) =>
      this.changeFailures(db, (current, now) => {
        for (const key of keys) {
          const heldUntil = current[key]?.heldUntil;
          if (heldUntil !== undefined && Date.parse(heldUntil) <= now.getTime()) {
            delete current[key];
          }
        }
      }),
    );
  }

  // Raw SQL only, so any executor will do; see queueLimits for why it is not Kysely<DesktopMlDatabase>.
  private async readFailures(db: QueryExecutorProvider): Promise<DesktopModelFailures> {
    const { rows } = await sql<{ value: unknown }>`SELECT value FROM system_metadata
      WHERE key=${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
    const parsed = failuresSchema.safeParse(rows[0]?.value ?? {});
    return parsed.success ? parsed.data : {};
  }

  /** The record's lock, held to the end of the transaction. Taking it again in the same transaction is free. */
  private async lockFailures(db: Transaction<DesktopMlDatabase>): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(912740, 2)`.execute(db);
  }

  /** Read, change and write the record under one lock; entries with nothing left to say are dropped. */
  private async changeFailures(
    db: Transaction<DesktopMlDatabase>,
    change: (failures: DesktopModelFailures, now: Date) => void,
  ): Promise<void> {
    await this.lockFailures(db);
    const failures = await this.readFailures(db);
    const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(db);
    const now = new Date(rows[0].now);
    change(failures, now);
    for (const [key, entry] of Object.entries(failures)) {
      // A count and the record of a withdrawal are good for an hour (a qualification's life), by which time
      // the desktop has qualified again. The hand-backs have a window of their own and outlive them.
      const handingBack =
        !!entry.cancels &&
        !!entry.cancelsFrom &&
        now.getTime() - new Date(entry.cancelsFrom).getTime() < DESKTOP_CANCEL_WINDOW_SECONDS * 1000;
      if (now.getTime() - new Date(entry.at).getTime() > 3_600_000) {
        if (handingBack) {
          failures[key] = {
            failures: 0,
            at: entry.cancelAt ?? entry.cancelsFrom!,
            cancels: entry.cancels,
            cancelsFrom: entry.cancelsFrom,
            cancelAt: entry.cancelAt,
            cancelLease: entry.cancelLease,
            stopFailed: entry.stopFailed,
          };
        } else delete failures[key];
      } else if (!entry.heldUntil && entry.failures === 0 && !handingBack) delete failures[key];
    }
    await sql`INSERT INTO system_metadata (key, value)
      VALUES (${SystemMetadataKey.FrameleafDesktopModelFailures}, ${JSON.stringify(failures)}::text::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`.execute(db);
  }

  async cancel(id: string): Promise<boolean> {
    const cancelled = await this.db.transaction().execute(async (db) => {
      const row = await db
        .updateTable('desktop_ml_task')
        .set({ state: 'cancelled', input: null, result: null })
        .where('id', '=', id)
        .where('state', 'in', ['pending', 'running'])
        .returning('attemptId')
        .executeTakeFirst();
      if (!row) return false;
      if (row.attemptId)
        await db
          .updateTable('desktop_ml_attempt')
          .set({ outcome: 'cancelled' })
          .where('id', '=', row.attemptId)
          .execute();
      return true;
    });
    if (cancelled) this.notifyResult(id);
    return cancelled;
  }

  async hasLiveAttempt(id: string): Promise<boolean> {
    const task = await this.db.selectFrom('desktop_ml_task').select('modelKey').where('id', '=', id).executeTakeFirst();
    if (!task) return false;
    const keys = [...equivalentDesktopModelKeys(task.modelKey)];
    const household = householdMatch(await desktopHouseholdDevices(this.db));
    const { rows } = await sql<{ ownerId: string }>`
      SELECT u.id AS "ownerId" FROM desktop_ml_task t
      JOIN desktop_ml_attempt a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.generation=t.generation
      JOIN desktop_worker_session w ON w.id=a."workerSessionId" AND w."deviceId"=a."deviceId"
      JOIN desktop_device d ON d.id=a."deviceId"
      JOIN "user" u ON u.id=d."userId" AND (u.id=t."ownerId" ${household})
      JOIN session p ON p.id=w."photoSessionId" AND p."userId"=u.id
      WHERE t.id=${id} AND t.state='running' AND t."deadlineAt">clock_timestamp()
        AND a.outcome IS NULL AND a."expiresAt">clock_timestamp()
        AND a."authorizationEpoch"=d."authorizationEpoch" AND w."authorizationEpoch"=d."authorizationEpoch"
        AND w."revokedAt" IS NULL AND w."expiresAt">clock_timestamp()
        AND w."lastSeenAt">${seenSince}
        AND w."modelKeys" ?| ${keys}::text[]
        AND d.state='preparing' AND d.mode='client-worker' AND d."revokedAt" IS NULL
        AND u."deletedAt" IS NULL AND (p."expiresAt" IS NULL OR p."expiresAt">clock_timestamp())
      LIMIT 1`.execute(this.db);
    return !!rows[0] && desktopWorkerAccountAllowed(this.db, rows[0].ownerId);
  }

  /**
   * FL-456: one of the owner's approved Frameleaf Desktop helpers, or (FL-1484) a computer that works on
   * everyone's photos, is online (seen within `DESKTOP_PRESENCE_SECONDS`) and has `modelKey` (or an
   * equivalent runtime revision's key) registered as ready on its active session.
   */
  async hasReadyWorker(ownerId: string, modelKey: string, options: { household?: boolean } = {}): Promise<boolean> {
    const household = householdMatch(options.household === false ? [] : await desktopHouseholdDevices(this.db));
    const keys = [...equivalentDesktopModelKeys(modelKey)];
    const chosen = options.household === false ? undefined : chosenDesktop(await readDesktopChoices(this.db), modelKey);
    const only = chosen ? sql`AND d.id = ${chosen}::uuid` : sql``;
    const { rows } = await sql<{ userId: string }>`
      SELECT u.id AS "userId" FROM desktop_device d
      JOIN "user" u ON u.id=d."userId" AND u."deletedAt" IS NULL
      JOIN desktop_worker_session w ON w."deviceId"=d.id AND w."authorizationEpoch"=d."authorizationEpoch"
      JOIN session p ON p.id=w."photoSessionId" AND p."userId"=u.id
      WHERE (d."userId"=${ownerId} ${household}) ${only} AND d.state='preparing' AND d.mode='client-worker'
        AND d."revokedAt" IS NULL AND w."revokedAt" IS NULL AND w."expiresAt">clock_timestamp()
        AND w."lastSeenAt">${seenSince}
        AND w."modelKeys" ?| ${keys}::text[]
        AND (p."expiresAt" IS NULL OR p."expiresAt">clock_timestamp())
      LIMIT 16`.execute(this.db);
    for (const row of rows) {
      // the computer's own account must still be allowed to help
      if (await desktopWorkerAccountAllowed(this.db, row.userId)) return true;
    }
    return false;
  }

  /**
   * Whether an eligible ready desktop helper for `(ownerId, modelKey)` currently holds at least one
   * active attempt (i.e., it is saturated with leased work rather than absent or stuck).
   */
  async hasActiveWorker(ownerId: string, modelKey: string, options: { household?: boolean } = {}): Promise<boolean> {
    const household = householdMatch(options.household === false ? [] : await desktopHouseholdDevices(this.db));
    const keys = [...equivalentDesktopModelKeys(modelKey)];
    const chosen = options.household === false ? undefined : chosenDesktop(await readDesktopChoices(this.db), modelKey);
    const only = chosen ? sql`AND d.id = ${chosen}::uuid` : sql``;
    const { rows } = await sql<{ userId: string }>`
      SELECT u.id AS "userId" FROM desktop_device d
      JOIN "user" u ON u.id=d."userId" AND u."deletedAt" IS NULL
      JOIN desktop_worker_session w ON w."deviceId"=d.id AND w."authorizationEpoch"=d."authorizationEpoch"
      JOIN session p ON p.id=w."photoSessionId" AND p."userId"=u.id
      WHERE (d."userId"=${ownerId} ${household}) ${only} AND d.state='preparing' AND d.mode='client-worker'
        AND d."revokedAt" IS NULL AND w."revokedAt" IS NULL AND w."expiresAt">clock_timestamp()
        AND w."lastSeenAt">${seenSince}
        AND w."modelKeys" ?| ${keys}::text[]
        AND (p."expiresAt" IS NULL OR p."expiresAt">clock_timestamp())
        AND EXISTS (
          SELECT 1 FROM desktop_ml_attempt a
          WHERE a."workerSessionId"=w.id AND a."deviceId"=d.id
            AND a."authorizationEpoch"=d."authorizationEpoch"
            AND a.outcome IS NULL AND a."expiresAt">clock_timestamp()
        )
      LIMIT 16`.execute(this.db);
    for (const row of rows) {
      if (await desktopWorkerAccountAllowed(this.db, row.userId)) return true;
    }
    return false;
  }

  /** FL-1484: whether this photo is Locked, which keeps it off another account's computers. */
  async isLockedAsset(assetId: string): Promise<boolean> {
    const { rows } = await sql<{
      locked: boolean;
    }>`SELECT ${lockedAssetIdExists(sql`${assetId}::uuid`)} AS locked`.execute(this.db);
    return !!rows[0]?.locked;
  }

  /** One photo as it is now, for a task made outside a queued job that recorded it (`guardAssetSource`). */
  async assetSource(assetId: string): Promise<AssetSourceAuthority | undefined> {
    const snapshot = await readAssetSource(this.db, assetId, false);
    return (
      snapshot && {
        ownerId: snapshot.ownerId,
        snapshot,
        assertCurrent: (tx) => assertAssetSource((tx ?? this.db) as unknown as Kysely<DB>, snapshot),
      }
    );
  }

  result(id: string): Promise<TaskMetadata | undefined> {
    return this.db
      .selectFrom('desktop_ml_task')
      .select(taskColumns)
      .where('id', '=', id)
      .where('state', '!=', 'consumed')
      .executeTakeFirst();
  }

  async assertAdoption(
    id: string,
    expected: Pick<Task, 'ownerId' | 'modelKey' | 'authorityKey' | 'configSha256' | 'inputSha256'>,
    transaction?: Transaction<DB>,
  ): Promise<void> {
    const assert = async (db: Transaction<DesktopMlDatabase>) => {
      const attempt = await db
        .selectFrom('desktop_ml_attempt as attempt')
        .innerJoin('desktop_ml_task as task', 'task.attemptId', 'attempt.id')
        .select([
          'attempt.id',
          'attempt.deviceId',
          'attempt.workerSessionId',
          'attempt.qualificationId',
          'attempt.authorizationEpoch',
          'attempt.generation',
        ])
        .where('task.id', '=', id)
        .where('task.state', '=', 'completed')
        .where('attempt.outcome', '=', 'completed')
        .executeTakeFirst();
      if (!attempt?.workerSessionId) throw new Error('desktop_result_authority_lost');
      const worker = await lockDesktopWorkerForAdoption(db, { ...attempt, sessionId: attempt.workerSessionId });
      if (!worker || (worker.ownerId !== expected.ownerId && !worker.household))
        throw new Error('desktop_result_authority_lost');
      const task = await db
        .selectFrom('desktop_ml_task')
        .select(['id', 'modelKey', 'configSha256', 'inputKind'])
        .where('id', '=', id)
        .where('state', '=', 'completed')
        .where('attemptId', '=', attempt.id)
        .where('generation', '=', attempt.generation)
        .where('ownerId', '=', expected.ownerId)
        .where('modelKey', '=', expected.modelKey)
        .where('authorityKey', '=', expected.authorityKey)
        .where('configSha256', '=', expected.configSha256)
        .where('inputSha256', '=', expected.inputSha256)
        .where('deadlineAt', '>', sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (!task || worker.modelKeys.every((key) => !sameModel(task.modelKey, key)))
        throw new Error('desktop_result_authority_lost');
    };
    if (transaction)
      await assert(transaction.withTables<DesktopMlTables & DesktopWorkerTables & DesktopQualificationTables>());
    else await this.db.transaction().execute(assert);
  }

  /** `forget`: FL-1058, a guest selfie task leaves no consumed row (nor its input hash) behind. */
  async discard(id: string, forget = false): Promise<void> {
    if (forget) {
      await this.db.deleteFrom('desktop_ml_task').where('id', '=', id).execute();
      return;
    }
    await this.db
      .updateTable('desktop_ml_task')
      .set({
        state: 'consumed',
        result: null,
        input: null,
        disclosure: null,
        config: sql<Record<string, unknown>>`'{}'::jsonb`,
      })
      .where('id', '=', id)
      .where('state', '=', 'completed')
      .execute();
    await this.db
      .deleteFrom('desktop_ml_task')
      .where('id', '=', id)
      .where('state', 'in', ['cancelled', 'failed'])
      .execute();
  }

  private withAttempt<T>(
    grant: DesktopWorkerGrant,
    id: string,
    operation: (db: Transaction<DesktopMlDatabase>, task: TaskMetadata, credentialExpiry: Date) => Promise<T>,
    state: 'running' | 'finished' = 'running',
    transaction?: Transaction<DesktopMlDatabase>,
  ): Promise<T | undefined> {
    const execute = async (db: Transaction<DesktopMlDatabase>) => {
      const worker = await lockDesktopWorker(db, grant);
      if (!worker) return;
      const attempt = await db
        .selectFrom('desktop_ml_attempt')
        .selectAll()
        .where('id', '=', id)
        .where('deviceId', '=', grant.deviceId)
        .where('workerSessionId', '=', grant.sessionId)
        .where('authorizationEpoch', '=', grant.authorizationEpoch)
        .executeTakeFirst();
      if (!attempt) return;
      const task = await db
        .selectFrom('desktop_ml_task')
        .select(taskColumns)
        .where('id', '=', attempt.taskId)
        .where('attemptId', '=', id)
        .where('generation', '=', attempt.generation)
        .where('state', 'in', state === 'running' ? ['running'] : ['completed', 'consumed'])
        .where('deadlineAt', '>', sql<Date>`clock_timestamp()`)
        .where(mayRun(worker))
        .forUpdate()
        .executeTakeFirst();
      if (!task) return;
      if (worker.modelKeys.every((key) => !sameModel(task.modelKey, key))) return;
      const live = await db
        .selectFrom('desktop_ml_attempt')
        .select('id')
        .where('id', '=', id)
        .$if(state === 'running', (query) => query.where('outcome', 'is', null))
        .$if(state === 'finished', (query) => query.where('outcome', '=', 'completed'))
        .$if(state === 'running', (query) => query.where('expiresAt', '>', sql<Date>`clock_timestamp()`))
        .executeTakeFirst();
      if (!live) return;
      return operation(db, task, new Date(worker.expiresAt));
    };
    return transaction ? execute(transaction) : this.db.transaction().execute(execute);
  }
}
